extends "res://tests/support_case.gd"
## Nobody reads or writes as somebody else (SU-163 to SU-165, GD-081, GD-082).


func _nothing(_any: Variant = null) -> void:
	pass


func test_the_secret_is_written_after_the_first_message_and_never_before() -> void:
	await start()
	support.changed.connect(_nothing)
	await pass_time(100.0)
	var one := support.open_conversation("one")
	check_equal(kept(Secret.KEY), [])
	await pass_time(2.0)
	check_equal(kept(Secret.KEY).size(), 1)
	check_equal(secret_of(server.posts()[0]), "")
	one.send("two")
	await pass_time(2.0)
	check_equal(secret_of(server.posts()[1]), server.devices[0]["secret"])
	check_equal(server.devices.size(), 1)
	# The next run finds it, and reads.
	kill()
	await start()
	support.changed.connect(_nothing)
	await pass_time(3.0)
	check_equal(texts(support.conversation(str(listed()[0]["id"]))), [])
	check_equal(listed()[0]["subject"], "one")


func test_a_sign_out_deletes_the_secret_of_who_signed_out() -> void:
	await start()
	core.identity.set_user_id("ana")
	support.open_conversation("one")
	await pass_time(2.0)
	check_equal(kept(Secret.KEY).size(), 1)
	check(not str(files).contains('"ana"') or not str(files).contains("user ana"), "a hash")
	core.identity.set_user_id(null)
	check_equal(kept(Secret.KEY), [])
	check_equal(listed(), [])
	# Said again at a start after the session ended, and by a game that starts support later, or never.
	core.identity.set_user_id("ana")
	support.open_conversation("two")
	await pass_time(2.0)
	kill()
	game()
	check_equal(kept(Secret.KEY).size(), 1)
	core.identity.set_user_id(null)
	check_equal(kept(Secret.KEY), [])


func test_the_first_who_signs_in_goes_on_and_the_next_does_not() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(2.0)
	core.identity.set_user_id("ana")
	check_equal(one.get_snapshot()["status"], "idle")
	one.send("two")
	await pass_time(2.0)
	check_equal(server.texts().size(), 2)
	core.identity.set_user_id("bob")
	check_equal(texts(one), [])
	check_equal(one.get_snapshot()["conversation"], null)
	one.send("three")
	support.changed.connect(_nothing)
	await pass_time(100.0)
	check_equal(server.texts(), ["one", "two"])
	check_equal(reasons, PackedStringArray(["not-found"]))
	check_equal(listed(), [])
	# Bob writes, and has a device of his own.
	support.open_conversation("four")
	await pass_time(2.0)
	check_equal(server.devices.size(), 2)
	check_equal(listed().size(), 1)


func test_what_nobody_had_written_is_of_the_first_who_signs_in_also_without_the_module() -> void:
	server.is_off = true
	await start()
	support.open_conversation("nobody's")
	await pass_time(1.0)
	kill()
	# Ana comes and goes in a run that starts another module, and never support.
	game()
	core.store.is_held = false
	core.identity.set_user_id("ana")
	core.identity.set_user_id(null)
	kill()
	await start()
	check_equal(listed(), [])
	core.identity.set_user_id("bob")
	check_equal(listed(), [])
	core.identity.set_user_id("ana")
	check_equal(listed().size(), 1)


func test_a_change_of_person_drops_the_snapshot_and_keeps_their_messages_unseen() -> void:
	await start(with_tokens())
	core.identity.set_user_id("ana")
	support.changed.connect(_nothing)
	support.open_conversation("ana's").send("more")
	await pass_time(3.0)
	server.is_off = true
	var waiting := support.open_conversation("waits")
	await pass_time(1.0)
	support.set_attributes({"of": "ana"})
	core.identity.set_user_id("bob")
	check_equal([listed(), texts(waiting), support.get_snapshot()["unread"]], [[], [], 0])
	# What was on its way when she left arrives as hers: here it finds no network either.
	await pass_time(0.1)
	server.is_off = false
	support.open_conversation("bob's")
	await pass_time(5.0)
	check(not body(-1).has("attributes"), "hers")
	check_equal(server.texts(), ["ana's", "more", "bob's"])
	check(not str(support.get_snapshot()).contains("ana"), "nothing of hers")
	core.identity.set_user_id("ana")
	check_equal(texts(waiting), ["waits"])
	await pass_time(5.0)
	check_equal(server.texts(), ["ana's", "more", "bob's", "waits"])
	for one: Dictionary in server.conversations:
		check_equal(one["owner"], "u:bob" if one["subject"] == "bob's" else "u:ana")


func test_nothing_is_sent_as_nobody_while_a_token_is_due() -> void:
	expected_errors = ["Nonexistent function 'nothing_like_it'"]
	var gone := Label.new()
	var broken_late := func() -> String:
		await tree.process_frame
		var nobody: Variant = null
		@warning_ignore("unsafe_method_access")
		nobody.nothing_like_it()
		return "x"
	var broken := func() -> Variant:
		var nobody: Variant = null
		@warning_ignore("unsafe_method_access")
		nobody.nothing_like_it()
		return "x"
	var never := func() -> String:
		await node.tree_exited
		return server.token("ana")
	var hooks: Array[Variant] = [broken, broken_late, never, gone.get_text, "no function", func() -> Variant: return null, func() -> String: return "", func() -> Variant: return 5, func() -> Variant: return {"token": "x"},
		func() -> Variant: return true, func(_an: int, _argument: int) -> Variant: return false, func(_an: int) -> bool: return true, func() -> Variant: return Node, func() -> String: return "iut_x", func() -> String: return "iut_%s.x" % "a".repeat(5000)]
	gone.free()
	for hook: Variant in hooks:
		await start({"get_user_token": hook, "timeout": 5.0})
		core.identity.set_user_id("ana")
		var one := support.open_conversation("mine")
		await pass_time(8.0)
		check_equal(server.asked.size(), 0, str(hook))
		check_equal(support.get_snapshot()["status"], "waiting-for-token", str(hook))
		check_equal(statuses(one), ["sending"])
		check(reasons.has("token-unavailable"), str(hook))
		reasons.clear()
		support.forget()
		kill()
	await start(with_tokens())
	core.identity.set_user_id("ana")
	var one := support.open_conversation("mine")
	await pass_time(1.0)
	check_equal(statuses(one), ["sent"])
	check_equal(kept(Secret.KEY), [], "no device was made")


func test_a_user_who_has_no_token_writes_as_the_device() -> void:
	await start({"get_user_token": func() -> Variant: return false})
	core.identity.set_user_id("guest-4")
	var one := support.open_conversation("one")
	await pass_time(2.0)
	check_equal(statuses(one), ["sent"])
	check_equal(server.devices.size(), 1)
	# Once there is one, it is theirs.
	support.get_user_token = func() -> Variant: return server.token("guest-4")
	support.changed.connect(_nothing)
	await pass_time(130.0)
	check_equal(server.conversations[0]["owner"], "u:guest-4")
	check_equal(kept(Secret.KEY), [])
	check_equal(listed().size(), 1)


func test_a_token_for_somebody_else_is_not_used_and_asked_for_once_more() -> void:
	var count: Array[int] = [0]
	await start({"get_user_token": func() -> String:
		count[0] += 1
		return server.token("bob")})
	core.identity.set_user_id("ana")
	support.open_conversation("mine")
	await pass_time(100.0)
	check_equal(count[0], 2)
	check_equal(server.asked.size(), 0)
	check_equal(reasons.count("token-unavailable"), 2)
	support.open_conversation("again")
	await pass_time(100.0)
	check_equal(count[0], 4, "when the player writes")


func test_a_token_that_comes_late_is_of_nobody() -> void:
	var asked: Array[String] = []
	await start({"get_user_token": func() -> String:
		var user := core.identity.current_user_id()
		asked.append(user)
		await core.wait(3.0)
		return server.token(user)})
	core.identity.set_user_id("ana")
	support.open_conversation("ana's")
	await pass_time(1.0)
	core.identity.set_user_id("bob")
	support.open_conversation("bob's")
	await pass_time(10.0)
	check_equal(asked, ["ana", "bob"])
	check_equal(server.texts(), ["bob's"])
	check_equal(server.conversations[0]["owner"], "u:bob")
	core.identity.set_user_id("ana")
	await pass_time(10.0)
	check_equal(server.conversations[1]["owner"], "u:ana")


func test_a_token_is_asked_for_a_minute_before_its_end_and_once_after_a_refusal() -> void:
	var count: Array[int] = [0]
	await start({"get_user_token": func() -> String:
		count[0] += 1
		return server.token("ana", 600)})
	core.identity.set_user_id("ana")
	var one := support.open_conversation("one")
	await pass_time(500.0)
	one.send("two")
	await pass_time(2.0)
	check_equal(count[0], 1)
	await pass_time(60.0)
	one.send("three")
	await pass_time(2.0)
	check_equal(count[0], 2)
	# A clock that jumps keeps none for ever.
	clock.ms += 3600 * 1000
	one.send("four")
	await pass_time(2.0)
	check_equal(count[0], 3)
	server.signature += 1
	one.send("five")
	await pass_time(2.0)
	check_equal(count[0], 4)
	check_equal(server.texts(), ["one", "two", "three", "four", "five"])
	support.get_user_token = func() -> String: return server.token("ana").trim_suffix("s2") + "s1"
	server.signature += 1
	one.send("six")
	await pass_time(20.0)
	check_equal(support.get_snapshot()["status"], "waiting-for-token")
	check_equal(server.devices.size(), 0, "never as a device")


func test_a_deployment_that_wants_tokens() -> void:
	server.are_tokens_required = true
	await start()
	check_equal(await _status_of_one(), "failed")
	kill()
	await start({"get_user_token": func() -> Variant: return false})
	core.identity.set_user_id("ana")
	check_equal(await _status_of_one(), "sending")


func _status_of_one() -> String:
	var one := support.open_conversation("one")
	await pass_time(5.0)
	return statuses(one)[0]


func test_what_the_device_had_is_claimed_once_somebody_has_a_token() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(2.0)
	server.is_off = true
	one.send("two")
	support.get_user_token = func() -> String: return server.token("ana")
	core.identity.set_user_id("ana")
	support.changed.connect(_nothing)
	server.is_off = false
	await pass_time(5.0)
	check_equal(server.conversations[0]["owner"], "u:ana")
	check_equal(server.texts(), ["one", "two"])
	check_equal(kept(Secret.KEY), [])


func test_a_first_message_whose_answer_was_lost_before_signing_in_is_stored_once() -> void:
	await start()
	server.lose_answers = 1
	support.open_conversation("one")
	await pass_time(0.2)
	support.get_user_token = func() -> String: return server.token("ana")
	core.identity.set_user_id("ana")
	support.changed.connect(_nothing)
	await pass_time(5.0)
	check_equal(server.texts(), ["one"])
	check_equal(server.conversations[0]["owner"], "u:ana")
	check_equal(listed().size(), 1)


func test_an_answer_that_comes_after_a_change_keeps_no_secret() -> void:
	await start()
	server.travel = func() -> void: await core.wait(2.0)
	support.open_conversation("one")
	await pass_time(5.0)
	core.identity.set_user_id("ana")
	core.identity.set_user_id("bob")
	await pass_time(10.0)
	check_equal(kept(Secret.KEY), [])
	check_equal(listed(), [])
	support.open_conversation("bob's")
	await pass_time(20.0)
	check_equal(server.conversations.filter(func(one: Dictionary) -> bool: return one["subject"] == "one").size(), 1)


func test_a_secret_the_server_no_longer_knows_opens_another_conversation() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(_nothing)
	await pass_time(3.0)
	server.devices.clear()
	one.send("two")
	await pass_time(5.0)
	check_equal(server.conversations.size(), 2)
	check_equal(texts(one), ["two"])
	check_equal(secret_of(server.asked[-1]), server.devices[0]["secret"])


func test_forget_deletes_the_secret_and_what_waits_also_when_the_disk_refuses_at_first() -> void:
	await start()
	var one := support.open_conversation("one")
	await pass_time(2.0)
	server.is_off = true
	one.send("two")
	await pass_time(1.0)
	files["message-%s-0-ffffffffffffffff" % "a".repeat(32)] = '{"message_id":"x"}'
	files["support-participant-ffffffffffffffff"] = '{"secret":"isp_other","owner":""}'
	no_remove[0] = true
	support.forget()
	check_equal([listed(), texts(one)], [[], []])
	server.is_off = false
	server.asked.clear()
	support.changed.connect(_nothing)
	one.changed.connect(_nothing)
	await pass_time(100.0)
	check_equal(server.asked.size(), 0, "nothing of it is sent or used meanwhile")
	check(kept("message").size() == 2 and kept(Secret.KEY).size() == 2, "it was refused")
	no_remove[0] = false
	core.runs.touch()
	check_equal([kept("message"), kept(Secret.KEY)], [[], []])
	support.open_conversation("new")
	await pass_time(2.0)
	check_equal(server.devices.size(), 2)


func test_forget_before_the_module_starts_and_before_the_first_frame() -> void:
	server.is_off = true
	await start()
	support.open_conversation("one")
	files["support-participant-ffffffffffffffff"] = '{"secret":"isp_other","owner":""}'
	kill()
	game()
	support.forget()
	check_equal([kept("message"), kept(Secret.KEY)], [[], []])
	check(support.init({"database_id": DATABASE}), "init")
	support.open_conversation("early")
	support.forget()
	support.open_conversation("later")
	first_frame()
	check_equal(listed().map(func(one: Dictionary) -> String: return one["subject"]), ["later"])


func test_forget_while_a_message_is_on_its_way() -> void:
	await start()
	server.travel = func() -> void: await core.wait(1.0)
	support.open_conversation("one")
	await pass_time(3.5)
	support.forget()
	await pass_time(10.0)
	check_equal([kept(Secret.KEY), kept("message"), listed()], [[], [], []])


func test_what_another_window_forgot_is_not_sent_nor_shown_here() -> void:
	await start()
	var here := support
	var mine := here.open_conversation("one")
	here.changed.connect(_nothing)
	await pass_time(3.0)
	var first := core
	await start()
	server.is_off = true
	mine.send("two")
	await pass_time(1.0)
	# A try that has left already would arrive.
	while here._is_sending:
		await pass_time(0.01)
	support.forget()
	server.is_off = false
	await pass_time(30.0)
	check_equal(server.texts(), ["one"])
	check_equal(here.get_snapshot()["conversations"], [])
	check_equal(texts(mine), [])
	check_equal([kept(Secret.KEY), kept("message")], [[], []])
	kill(first)


func test_two_windows_at_once_send_their_own_and_share_one_device() -> void:
	server.is_off = true
	await start()
	var first := core
	var here := support
	here.open_conversation("here")
	await start()
	support.open_conversation("there")
	check_equal(listed().size(), 1, "what the other wrote is its own")
	server.is_off = false
	await pass_time(40.0)
	check_equal(server.texts().count("here"), 1)
	check_equal(server.texts().count("there"), 1)
	# Somebody signs in in one of them: the other is nobody still, and reads nothing of theirs.
	core.identity.set_user_id("ana")
	support.open_conversation("of ana")
	await pass_time(3.0)
	here.changed.connect(_nothing)
	support.changed.connect(_nothing)
	await pass_time(70.0)
	check(not str(here.get_snapshot()).contains("of ana"), "hers")
	here.open_conversation("of nobody")
	await pass_time(70.0)
	check(not str(support.get_snapshot()).contains("of nobody"), "of nobody")
	check(str(support.get_snapshot()).contains("of ana"), "still hers")
	check(str(here.get_snapshot()).contains("of nobody"), "in memory")
	kill(first)


func test_of_two_that_find_what_a_third_left_one_sends_it() -> void:
	server.is_off = true
	await start()
	support.open_conversation("left")
	await pass_time(1.0)
	kill()
	await start()
	var first := core
	var here := support
	await start()
	server.is_off = false
	await pass_time(40.0)
	check_equal(server.texts(), ["left"])
	check_equal(server.to(POST, "/conversations").size(), 1)
	check_equal(kept("message"), [])
	check_equal(here._outbox.items.size() + support._outbox.items.size(), 0)
	kill(first)


func test_two_that_find_a_conversation_a_third_left_send_it_as_one() -> void:
	for number: int in 12:
		files.clear()
		server = FakeSupport.new(clock)
		server.is_off = true
		await start()
		var one := support.open_conversation("1")
		one.send("2")
		one.send("3")
		await pass_time(1.0)
		kill()
		server.is_off = number % 2 == 0
		await start()
		var first := core
		var here := support
		await start()
		if number % 3 == 0 and not listed().is_empty():
			support.conversation(str(listed()[0]["id"])).send("4")
		server.is_off = false
		await pass_time(60.0)
		check_equal([server.conversations.size(), server.devices.size()], [1, 1], "one conversation, of one device")
		check_equal(server.texts(), ["1", "2", "3", "4"].slice(0, server.texts().size()))
		check(server.texts().size() >= 3, "all of it")
		check_equal(kept("message"), [])
		check_equal(here._outbox.items.size() + support._outbox.items.size(), 0)
		kill(first)
		kill()


func test_what_waits_follows_the_conversation_that_was_opened_while_its_person_was_away() -> void:
	for is_closed: bool in [false, true]:
		files.clear()
		server = FakeSupport.new(clock)
		await start(with_tokens())
		core.identity.set_user_id("ana")
		await pass_time(0.5)
		server.travel = func() -> void: await core.wait(1.0)
		var one := support.open_conversation("1")
		one.send("2")
		await pass_time(2.5)
		if is_closed:
			support.close()
			await pass_time(5.0)
			check(support.init({"database_id": DATABASE}.merged(with_tokens())), "init")
			support._first_frame()
		else:
			core.identity.set_user_id("bob")
			await pass_time(5.0)
			core.identity.set_user_id("ana")
		await pass_time(30.0)
		check_equal(server.conversations.size(), 1, "one conversation")
		check_equal(server.texts(), ["1", "2"])
		kill()


func test_a_secret_of_nobody_is_of_who_asks_and_not_written_over() -> void:
	await start()
	core.identity.set_user_id("ana")
	var first := core
	var here := support
	await start()
	support.open_conversation("of nobody")
	await pass_time(3.0)
	here.open_conversation("of ana")
	await pass_time(5.0)
	check_equal(server.devices.size(), 1, "no second device")
	check_equal(kept(Secret.KEY).size(), 1)
	check(not support._can_ask(), "hers now")
	kill(first)


func test_the_secret_may_be_of_the_run_alone() -> void:
	await start()
	support._secret.open(core.ending(DATABASE), false)
	var one := support.open_conversation("one")
	await pass_time(2.0)
	one.send("two")
	await pass_time(2.0)
	check_equal(server.texts().size(), 2)
	check_equal(kept(Secret.KEY), [])
	core.identity.set_user_id("ana")
	core.identity.set_user_id("bob")
	check(not support._can_ask(), "of nobody else")


func test_a_device_that_refuses_to_store_goes_on_in_memory() -> void:
	no_write[0] = true
	await start()
	var one := support.open_conversation("one")
	one.send("two")
	await pass_time(3.0)
	one.send("three")
	await pass_time(3.0)
	check_equal(server.texts(), ["one", "two", "three"])
	check_equal(server.devices.size(), 1)
	core.identity.set_user_id("ana")
	core.identity.set_user_id(null)
	check(not support._can_ask(), "gone from memory too")


func test_what_a_stranger_wrote_on_the_device_is_taken_by_its_kind() -> void:
	var ending := Store.ending("https://inlet.example.com", DATABASE)
	var id := Text.uuid_v4()
	var whole := {"message_id": id, "owner": "", "conversation": "cnv_1/../../x?y", "body": {"text": "hello"}, "at": 5, "device": "", "had_token": false, "after": "", "was_again": false, "pictures": []}
	for name: String in whole:
		for value: Variant in [null, true, -1, 5, 2.5, "", "x", [], [null], {}, {"a": 1}]:
			files.clear()
			files["message-%s-a-%s" % ["b".repeat(32), ending]] = Json.write(whole.merged({"at": clock.ms, name: value}, true))
			files[Secret.KEY + "-" + ending] = Json.write({"secret": value, "owner": value})
			await start()
			check(support.get_snapshot()["conversations"] is Array, name)
			if not listed().is_empty():
				support.conversation(str(listed()[0]["id"])).get_snapshot()
			core.identity.set_user_id("ana")
			await pass_time(0.5)
			kill()
	for secret: String in ["isp_a\r\nX-Evil: 1", "isp_", "x", "isp_" + "a".repeat(500)]:
		files.clear()
		files[Secret.KEY + "-" + ending] = Json.write({"secret": secret, "owner": ""})
		await start()
		check(not support._can_ask(), secret.left(20))
		kill()


func test_the_installation_leaves_what_waits_in_every_run_and_database() -> void:
	server.is_off = true
	await start()
	core.identity.set_analytics_on(true)
	var id := core.identity.installation_id_for(&"support")
	support.open_conversation("one")
	await pass_time(1.0)
	check(files[kept("message")[0]].contains('"installationId":"' + id), "attached")
	support.close()
	core.identity.forgotten.connect(support._forget)
	core.identity.forget()
	core.store.finish()
	check(not str(files).contains(id), "still there")
	check_equal(kept("message").size(), 1)


func test_no_message_signal_or_file_name_holds_the_secret_or_a_token() -> void:
	var console := preload("res://tests/console.gd").new()
	OS.add_logger(console)
	core = null
	await start({"get_user_token": func() -> Variant: return server.token("ana") if core.identity.current_user_id() == "ana" else server.token("somebody-else")})
	support.changed.connect(_nothing)
	var one := support.open_conversation("my words", {"email": "nonsense", "images": [png()]})
	await pass_time(3.0)
	var device: String = server.devices[0]["secret"]
	server.next = [{"route": "/messages", "status": 400, "body": {"error": {"code": "x"}}}, {"route": "/messages", "status": 500, "body": null}, {"route": "/client", "status": 401, "body": {"error": {"code": "participant_invalid"}}}]
	one.send("two")
	one.send("three")
	await pass_time(20.0)
	core.identity.set_user_id("ana")
	await pass_time(20.0)
	server.signature += 1
	support.open_conversation("four")
	await pass_time(20.0)
	core.identity.set_user_id("bob")
	support.open_conversation("five")
	await pass_time(20.0)
	support.forget()
	support.close()
	OS.remove_logger(console)
	var proofs: Array[String] = [device, "isp_", "iut_"]
	for asked: Dictionary in server.asked:
		if token_in(asked) != "":
			proofs.append(token_in(asked))
	check(proofs.size() > 3, "a token was used")
	var heard := "\n".join(said) + "\n".join(console.errors) + "\n".join(console.warnings) + str(files.keys()) + "\n".join(server.paths) + str(server.asked.map(func(asked: Dictionary) -> String: return Json.write(asked["body"])))
	check(heard.length() > 1000, "something was said")
	for proof: String in proofs:
		check(not heard.contains(proof), "a proof was said")
	for words: String in ["my words", "three", "four"]:
		check(not "\n".join(said).contains(words), "what a player wrote was said")


# --- Whatever happens on a shared device ---


## As the test of the same name in packages/sdk/test/support.test.ts: people, networks, restarts and windows in an order that each seed
## decides, and whoever is there never sees, nor writes into, what is another's. Nothing that was written is lost.
static func _may_be(text: String, who: String) -> bool:
	return text.begins_with(("-" if who == "" else who) + ":") or text.begins_with("-:")


func _story(number: int, has_tokens: bool) -> void:
	var dice := RandomNumberGenerator.new()
	dice.seed = number
	files.clear()
	cores.clear()
	server = FakeSupport.new(clock)
	var options := with_tokens() if has_tokens else {}
	var begin := func() -> void:
		await start(options)
		var here := core
		support._dice.seed = number
		server.travel = func() -> void: await here.wait(dice.randf() * 3.0)
	await begin.call()
	var who := ""
	var open: Array[InletConversation] = []
	var written: Array[String] = []
	var look := func(who_is_there: String) -> void:
		var all := open.duplicate()
		for one: Dictionary in listed():
			check(_may_be(str(one["subject"]), who_is_there), "story %d: %s saw the subject %s" % [number, who_is_there, one["subject"]])
			all.append(support.conversation(str(one["id"])))
		for one: InletConversation in all:
			for text: String in texts(one):
				check(_may_be(text, who_is_there), "story %d: %s saw %s" % [number, who_is_there, text])
	for step: int in 40:
		var acts: Array[String] = ["write", "write", "send", "person", "person", "network", "lose", "restart", "wait", "wait", "show", "close"]
		if written.size() - server.stored.size() >= 18:
			acts = ["person", "network", "wait", "restart"]
		match acts[dice.randi() % acts.size()]:
			"write":
				written.append("%s:%d" % ["-" if who == "" else who, step])
				open.append(support.open_conversation(written[-1]))
			"send":
				if not open.is_empty() and not texts(open[-1]).is_empty():
					written.append("%s:%d" % ["-" if who == "" else who, step])
					open[-1].send(written[-1])
			"person":
				who = ["", "A", "B"][dice.randi() % 3]
				core.identity.set_user_id(who)
			"network":
				server.is_off = not server.is_off
			"lose":
				server.lose_answers = 1
			"restart":
				kill()
				open.clear()
				who = ""
				await begin.call()
			"close":
				support.close()
				check(support.init({"database_id": DATABASE}.merged(options)), "init")
				support._first_frame()
			"show":
				if not support.changed.is_connected(_nothing):
					support.changed.connect(_nothing)
				for one: InletConversation in open:
					if not one.changed.is_connected(_nothing):
						one.changed.connect(_nothing)
			"wait":
				await pass_time(dice.randf() * 20.0)
		look.call(who)
	server.is_off = false
	server.lose_answers = 0
	if not support.changed.is_connected(_nothing):
		support.changed.connect(_nothing)
	for person: String in ["", "A", "B", "A", "B"]:
		who = person
		core.identity.set_user_id(who)
		await pass_time(400.0)
		look.call(who)
		if has_tokens and who != "":
			var owned := server.conversations.filter(func(one: Dictionary) -> bool: return one["owner"] == "u:" + who).map(func(one: Dictionary) -> String: return one["id"])
			var shown := listed().map(func(one: Dictionary) -> String: return one["id"])
			owned.sort()
			shown.sort()
			check_equal(shown, owned, "story %d: what %s has" % [number, who])
	for one: Dictionary in server.conversations:
		var people := {}
		for entry: Dictionary in one["entries"]:
			var by: String = str(entry["text"]).get_slice(":", 0)
			if by != "-":
				people[by] = true
				check(not str(one["owner"]).begins_with("u:") or str(one["owner"]) == "u:" + by, "story %d: %s has the words of %s" % [number, one["owner"], by])
		check(people.size() <= 1, "story %d: %s in one conversation" % [number, people.keys()])
	var arrived := server.texts()
	for text: String in written:
		check(arrived.has(text), "story %d: %s was lost" % [number, text])
		if has_tokens and not text.begins_with("-:"):
			check_equal(arrived.count(text), 1, "story %d: %s" % [number, text])
	support.close()
	kill()


func test_stories_with_tokens() -> void:
	for number: int in 25:
		await _story(number + 1, true)


func test_stories_without_tokens() -> void:
	for number: int in 25:
		await _story(number + 1001, false)
