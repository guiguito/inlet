extends "res://tests/analytics_case.gd"
## The analytics module (GD-050 to GD-055, AN-220 to AN-235).

const Identity := preload("res://addons/inlet/core/identity.gd")


func _installation() -> String:
	return Json.text_of(StoreFiles.new(FOLDER).read(Identity.INSTALLATION), "id")


func _opted_out() -> bool:
	return StoreFiles.new(FOLDER).has(Identity.OPT_OUT)


func test_the_first_launch_sends_the_standard_events_first_and_what_is_tracked_as_the_server_takes_it() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	analytics.track("level_done", {"category": "game", "params": {"level": 3, "time": 41.5, "door": &"red", "won": true}})
	await enter()
	var events := await flush()
	check_equal(names(events), PackedStringArray(["app_installed", "app_started", "level_done"]))
	var event := events[2]
	check_equal(event["params"], {"level": 3, "time": 41.5, "door": "red", "won": true})
	check_equal(event["category"], "game")
	check_equal(event["installationId"], _installation())
	check_equal(event["sessionId"], events[1]["sessionId"])
	check_equal(event["app"], {"version": "1.0.0"})
	check_equal(event["sdk"], {"name": "inlet-godot", "version": "0.1.0"})
	check_equal(event["runtime"]["name"], "godot")
	check_equal(events[1]["category"], "standard")
	check_equal(events[1]["params"], {"trigger": "launch", "crashReporting": false})
	check(not event.has("ephemeral"), "ephemeral")
	var first_body: Dictionary = server.asked[0]["body"]
	check(typeof(first_body["sentAt"]) == TYPE_STRING, "sentAt")
	check_equal(drops, [] as Array[Array])
	# The next launch: no install again, and the same installation.
	await analytics.flush()
	await frames(10)
	server.asked.clear()
	inlet.free()
	await start()
	events = await flush()
	check_equal(names(events), PackedStringArray(["app_started"]))
	check_equal(events[0]["installationId"], _installation())


func test_an_update_is_said_with_the_version_before() -> void:
	await start()
	await flush()
	inlet.free()
	server.asked.clear()
	game()
	inlet._core.common["version"] = "1.1.0"
	analytics.init({"database_id": DATABASE})
	await enter()
	var events := await flush()
	check_equal(names(events), PackedStringArray(["app_updated", "app_started"]))
	check_equal(events[0]["params"], {"previousVersion": "1.0.0"})


func test_screen_user_attribution_and_experiments() -> void:
	await start({"attribution": "ad", "experiments": {"door": "a"}})
	inlet.set_user_id("u1")
	analytics.screen("menu", {"from": "start"})
	analytics.set_experiment("boss", "big")
	analytics.set_experiment("door", null)
	analytics.set_experiment("not a key", "x")
	analytics.track("one", {"attribution": "other", "experiments": {"once": "yes"}, "timestamp": 1_800_000_000.5})
	var events := await flush()
	var screen: Dictionary = events[-2]
	check_equal(screen["name"], "screen_viewed")
	check_equal(screen["params"], {"from": "start", "screen": "menu"})
	check_equal([screen["userId"], screen["attribution"], screen["experiments"]], ["u1", "ad", {"door": "a"}])
	var one: Dictionary = events[-1]
	check_equal([one["attribution"], one["experiments"], one["timestamp"]], ["other", {"boss": "big", "once": "yes"}, "2027-01-15T08:00:00.500Z"])
	# Kept with the installation.
	inlet.free()
	server.asked.clear()
	await start()
	analytics.track("two")
	events = await flush()
	check_equal([events[-1]["attribution"], events[-1]["experiments"]], ["ad", {"boss": "big"}])


func test_a_reset_and_a_session_that_ran_out_start_new_sessions() -> void:
	await start({"session_timeout_minutes": 1})
	var first := analytics.get_session_id()
	inlet.reset()
	check(analytics.get_session_id() != first, "another")
	# Over, then played again.
	inlet._core.identity.session_timeout = 0.0
	await frames(2)
	inlet._core.identity.session_timeout = 60.0
	inlet._core.identity._active = [-1000.0, 0.0]
	analytics.track("back")
	var events := await flush()
	check_equal(names(events), PackedStringArray(["app_installed", "app_started", "app_started", "app_started", "back"]))
	check_equal([events[2]["params"]["trigger"], events[3]["params"]["trigger"]], ["reset", "resume"])


func test_an_event_with_a_vector_is_dropped_and_its_param_named() -> void:
	await start()
	analytics.track("moved", {"params": {"to": Vector2.ONE}})
	analytics.track("not a name")
	check_equal(drops[0], ["bounds", {"code": "invalid_event", "field": "params.to", "name": "moved"}])
	check_equal(drops[1][0], "bounds")
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started"]))


func test_before_send_changes_and_drops_and_one_that_broke_lets_nothing_through() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	# Set by the `_ready` of an autoload that comes later: it has all of the launch (GD-004).
	analytics.before_send = func(event: Dictionary) -> Variant:
		if event["name"] == "secret":
			return null
		if event["name"] == "app_started":
			return "not an event"
		event["event_id"] = "0193f2a4-7c1e-7abc-8def-0123456789ab"
		event["params"] = Json.dictionary_of(event, "params").merged({"seen_it": true})
		return event
	analytics.track("secret")
	analytics.track("kept")
	await enter()
	var events := await flush()
	check_equal(names(events), PackedStringArray(["app_installed", "kept"]))
	check(str(events[1]["eventId"]) != "0193f2a4-7c1e-7abc-8def-0123456789ab", "the ID is the event's own")
	check_equal(events[1]["params"], {"seen_it": true})
	check_equal(drops.map(func(drop: Array) -> String: return drop[0]), ["beforeSend", "beforeSend"])
	var gone := Node.new()
	analytics.before_send = gone.get_name.unbind(1)
	gone.free()
	analytics.track("after")
	check_equal(drops[-1][0], "beforeSend")
	check_equal(names(await flush()).size(), 2)


func test_a_stored_no_wins_over_the_setting_and_loses_to_the_option_in_code() -> void:
	await start()
	analytics.set_enabled(false)
	analytics.track("unheard")
	check_equal(drops[-1], ["disabled", {"name": "unheard"}])
	check(_opted_out(), "no opt-out")
	await frames(3)
	inlet.free()
	await start()
	check_equal(analytics.get_installation_id(), "")
	analytics.track("still")
	check_equal(drops[-1][0], "disabled")
	inlet.free()
	await start({"enabled": true})
	check(analytics.get_installation_id() != "", "on by code")
	check(not _opted_out(), "the no is still there")
	analytics.close()
	analytics.init({"database_id": DATABASE, "enabled": false})
	check(_opted_out(), "a no in code is kept")


func test_starting_off_makes_no_installation_and_writes_no_opt_out() -> void:
	ProjectSettings.set_setting("inlet/analytics/enabled", false)
	await start()
	analytics.track("unheard")
	analytics.screen("menu")
	check_equal(await flush(), [] as Array[Dictionary])
	check_equal(server.asked, [] as Array[Dictionary])
	check_equal(analytics.get_installation_id(), "")
	check(not _opted_out() and _installation() == "" and not on_disk("installed"), "something was written")
	check_equal(StoreFiles.new(FOLDER).keys(Identity.STATE), PackedStringArray())
	analytics.set_enabled(true)
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started"]))


func test_forgetting_leaves_the_id_in_no_file_and_no_queue() -> void:
	server.is_off = true
	await start()
	for number: int in 120:
		analytics.track("e%d" % number)
	await frames(2)
	analytics._write()
	inlet._core.identity.flag_crash({"session_id": analytics.get_session_id(), "installation_id": analytics.get_installation_id(), "kind": "exception", "at": 1})
	var id := analytics.get_installation_id()
	check(on_disk(id), "nothing to forget")
	analytics.set_enabled(false, true)
	# It takes some frames.
	inlet._core.store.finish()
	check(not on_disk(id), "the ID is still in a file")
	check_equal(analytics._queue.items.size() + analytics._held.size(), 0)
	check_equal(inlet._core.identity.installation_id_for(&"crash"), "")
	check(_opted_out(), "no opt-out")
	await frames(40)
	check(not on_disk(id), "written again")
	# The next yes makes another.
	server.is_off = false
	analytics.set_enabled(true)
	check(analytics.get_installation_id() not in ["", id], "the same")
	analytics.track("again")
	await until(func() -> bool: return analytics._queue.items.is_empty() or not server.events().is_empty(), 1.0)


func test_another_window_that_forgot_is_followed() -> void:
	await start()
	analytics.track("kept")
	analytics._write()
	var other := StoreFiles.new(FOLDER)
	other.remove(Identity.INSTALLATION)
	other.write(Identity.OPT_OUT, {"opted_out": true})
	inlet._touch_once()
	check_equal(analytics.get_installation_id(), "")
	inlet._core.store.finish()
	check_equal(StoreFiles.new(FOLDER).keys("events-"), PackedStringArray())
	check_equal(StoreFiles.new(FOLDER).keys(Identity.STATE), PackedStringArray())


func test_two_hundred_events_survive_a_kill_and_arrive_once() -> void:
	server.is_off = true
	await start()
	for number: int in 200:
		analytics.track("e%d" % number)
	# Two seconds later the game is killed.
	await tree.create_timer(1.5).timeout
	kill()
	server.is_off = false
	await start()
	# The mark of the run that died is not yet known to be that of a dead one.
	inlet._core.runs.look_again()
	await frames(20)
	var events := await flush()
	var ids := {}
	for event: Dictionary in events:
		ids[event["eventId"]] = ids.get(event["eventId"], 0) + 1
	var tracked := names(events)
	for number: int in 200:
		check(tracked.has("e%d" % number), "e%d is lost" % number)
	check_equal(ids.values().filter(func(times: int) -> bool: return times > 1), [])
	check_equal(events.size(), 203)
	await frames(20)
	check_equal(StoreFiles.new(FOLDER).keys("events-"), PackedStringArray())


func test_two_runs_open_at_once_send_every_event_once() -> void:
	server.is_off = true
	await start()
	var first := inlet
	var first_analytics := analytics
	for number: int in 120:
		first_analytics.track("first%d" % number)
	first_analytics._write()
	await start()
	for number: int in 30:
		analytics.track("second%d" % number)
	analytics._write()
	# The first one lives: it touches its mark, as it does each minute.
	first._touch_once()
	inlet._core.runs.look_again()
	await frames(10)
	online()
	await first_analytics.flush()
	await analytics.flush()
	var seen := names(server.events())
	check_equal(seen.size(), 153, "installed, two starts and 150")
	for number: int in 120:
		check_equal(seen.count("first%d" % number), 1, "first%d" % number)


func test_the_oldest_event_of_the_game_goes_first_when_the_queue_is_full_and_app_started_stays() -> void:
	server.is_off = true
	await start({"queue_size": 5})
	for number: int in 6:
		analytics.track("e%d" % number)
	check_equal(drops.size(), 3)
	check_equal([drops[0][0], drops[0][1]["name"]], ["queue-full", "e0"])
	analytics._write()
	online()
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started", "e3", "e4", "e5"]))


func test_a_429_pauses_and_a_413_halves_and_a_refusal_is_not_sent_again() -> void:
	server.next = [{"route": "/batch", "status": 429, "retry_after": 30.0}]
	await start()
	analytics.track("a")
	await flush()
	check_equal(server.asked.size(), 1)
	check(analytics._pacer.seconds_left() > 29.0, "no pause")
	await flush()
	check_equal(server.asked.size(), 1, "sent while paused")
	online()
	server.next = [{"route": "/batch", "status": 413}]
	await flush()
	var sizes := server.asked.map(func(one: Dictionary) -> int:
		var body: Dictionary = one["body"]
		return Json.list_of(body, "events").size())
	# The two of the start went at once, and were told to wait.
	check_equal(sizes, [2, 3, 2, 1])
	server.asked.clear()
	drops.clear()
	analytics.track("big")
	server.next = [{"route": "/batch", "status": 413}]
	await flush()
	check_equal(drops[0][1]["code"], "event_too_large")
	analytics.track("refused")
	server.next = [{"route": "/batch", "status": 200, "body": {"accepted": 0, "rejected": [{"index": 0, "code": "event_blocked"}]}}]
	await flush()
	check_equal([drops[1][0], drops[1][1]["code"]], ["refused", "event_blocked"])
	analytics.track("unauthorized")
	server.next = [{"route": "/batch", "status": 401, "body": {"error": {"code": "invalid_key"}}}]
	await flush()
	check_equal(drops[2][1]["code"], "invalid_key")
	await flush()
	check_equal(server.asked.size(), 3)
	check_equal(analytics._queue.items.size(), 0)


func test_a_server_that_does_not_answer_as_inlet_keeps_the_queue() -> void:
	server.next = [{"route": "/batch", "status": 200, "body": "<html>".to_utf8_buffer()}]
	await start()
	await flush()
	check_equal(analytics._queue.items.size(), 2)


func test_a_server_without_the_event_store_keeps_the_queue() -> void:
	server.capabilities = ["crash"]
	await start()
	analytics.track("a")
	var began := Time.get_ticks_msec()
	await flush()
	check(Time.get_ticks_msec() - began < 2000, "flush waited for nothing")
	check_equal(server.asked, [] as Array[Dictionary])
	check_equal(analytics._queue.items.size(), 3)
	server.capabilities = ["crash", "analytics"]
	# Ten minutes later.
	inlet._core.health = Inlet.Core.Health.new(inlet._core.clock, server)
	check_equal(names(await flush()).size(), 3)


func test_a_full_batch_leaves_at_once() -> void:
	await start({"batch_size": 10, "flush_interval": 100.0})
	await frames(10)
	server.asked.clear()
	for number: int in 12:
		analytics.track("e%d" % number)
	check(await until(func() -> bool: return server.events().size() >= 10, 2.0), "nothing left")


## GD-009: the tests run in an editor run.
func test_an_editor_run_sends_as_any_other() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	await enter()
	analytics.track("a")
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started", "a"]))
	check_equal(drops, [] as Array[Array])


## GD-035: the hooks come with the first frame, and what was tracked before it leaves all the same.
func test_a_flush_before_the_first_frame_waits_for_it() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	analytics.track("a")
	tree.root.add_child(inlet)
	await analytics.flush(5.0)
	check(names(server.events()).has("a"), "it returned before anything left: %s" % [names(server.events())])


func test_a_session_that_crashed_is_said_once() -> void:
	await start()
	var session := analytics.get_session_id()
	inlet._core.identity.flag_crash({"session_id": session, "installation_id": analytics.get_installation_id(), "app_version": "0.9", "app_build": "7", "kind": "unclean-exit", "at": 1_800_000_000_000})
	var events := await flush()
	var crashed: Dictionary = events[-1]
	check_equal(crashed["name"], "session_crashed")
	check_equal(crashed["params"], {"kind": "unclean-exit", "crashedAt": "2027-01-15T08:00:00.000Z"})
	check_equal([crashed["sessionId"], crashed["app"]], [session, {"version": "0.9", "build": "7"}])
	check_equal(inlet._core.identity.pending_flags(), [] as Array[Dictionary])


func test_app_started_says_whether_the_crash_module_watches() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	inlet.crash._can_watch = true
	check(inlet.crash.init({"database_id": "cdb_123456789012"}), "crash")
	await enter()
	var events := await flush()
	check_equal(events[1]["params"]["crashReporting"], true)


func test_a_dedicated_server_starts_no_analytics() -> void:
	game()
	analytics._is_dedicated = true
	ProjectSettings.set_setting("inlet/analytics/database_id", DATABASE)
	inlet._start_those_with_a_database()
	await enter()
	check(not analytics._is_started, "it started")
	check(analytics.init(), "by code")


func test_track_from_a_thread() -> void:
	await start()
	var thread := Thread.new()
	thread.start(func() -> void: analytics.track("from_a_thread", {"params": {"a": 1}}))
	thread.wait_to_finish()
	await frames(2)
	check(names(await flush()).has("from_a_thread"), "lost")


func test_standard_events_can_be_turned_off_and_a_closed_module_ends_its_flush() -> void:
	await start({"standard_events": {"app_installed": false, "app_started": false}})
	analytics.track("a")
	check_equal(names(await flush()), PackedStringArray(["a"]))
	analytics.close()
	analytics.track("after")
	await analytics.flush()
	check_equal(server.events().size(), 1)
	check(analytics.init({"database_id": DATABASE}), "again")
	await frames(3)
	analytics.track("b")
	check(names(await flush()).has("b"), "it does not come back")


func test_a_hook_or_a_listener_that_forgets_leaves_nothing_behind_and_stops_nothing() -> void:
	await start()
	await flush()
	analytics.before_send = func(event: Dictionary) -> Variant:
		if event["name"] == "no":
			analytics.set_enabled(false, true)
		return event
	analytics.track("no")
	check_equal(analytics._queue.items.size(), 0, "queued after forgetting")
	analytics.set_enabled(true)
	await flush()
	# And from within the answer of a batch.
	var forget := func(_id: String, _reason: String, _detail: Variant) -> void:
		analytics.set_enabled(false, true)
		analytics.set_enabled(true)
	analytics.dropped.connect(forget, CONNECT_ONE_SHOT)
	analytics.track("refused")
	server.next = [{"route": "/batch", "status": 401}]
	await flush()
	server.asked.clear()
	analytics.track("still_leaving")
	check(names(await flush()).has("still_leaving"), "nothing leaves any more")


func _count(events: Array[Dictionary], name: String) -> int:
	return names(events).count(name)


func test_close_and_init_in_one_run_keep_what_waited() -> void:
	server.is_off = true
	await start()
	analytics.track("old")
	analytics._write()
	analytics.close()
	check(analytics.init({"database_id": DATABASE}), "again")
	await frames(3)
	analytics.track("new")
	analytics._write()
	online()
	var events := await flush()
	check_equal([_count(events, "app_installed"), _count(events, "old"), _count(events, "new")], [1, 1, 1], str(names(events)))
	# And through another database: what waited for the first one is read again.
	server.is_off = true
	analytics.track("for_the_first")
	analytics._write()
	analytics.close()
	analytics.init({"database_id": "adb_other0000000"})
	await frames(3)
	analytics.close()
	analytics.init({"database_id": DATABASE})
	await frames(3)
	analytics.track("newer")
	analytics._write()
	online()
	server.asked.clear()
	events = await flush()
	check_equal([_count(events, "for_the_first"), _count(events, "newer")], [1, 1], str(names(events)))


func test_close_and_init_before_the_first_frame_lose_nothing() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	analytics.track("early")
	analytics.close()
	analytics.init({"database_id": DATABASE})
	await enter()
	var events := await flush()
	check_equal(names(events), PackedStringArray(["app_installed", "app_started", "early"]))


func test_what_was_held_for_another_database_is_told_and_the_install_is_said_again() -> void:
	game()
	analytics.init({"database_id": "adb_other0000000"})
	analytics.track("early")
	analytics.close()
	analytics.init({"database_id": DATABASE})
	await enter()
	var events := await flush()
	check_equal(names(events), PackedStringArray(["app_installed", "app_started"]))
	check_equal(drops.map(func(drop: Array) -> String: return drop[0]), ["disabled", "disabled", "disabled"])


func test_a_session_is_announced_once_however_often_analytics_is_started() -> void:
	await start()
	analytics.close()
	analytics.init({"database_id": DATABASE})
	await frames(3)
	check_equal(_count(await flush(), "app_started"), 1)


func test_the_events_of_the_start_carry_the_variant_of_this_launch() -> void:
	await start()
	analytics.record_experiments({"door": "a", "old": "x"})
	await flush()
	inlet.free()
	server.asked.clear()
	game()
	analytics.init({"database_id": DATABASE})
	analytics.track("given", {"experiments": {"door": "c"}})
	# The config module, which starts after this one.
	analytics.record_experiments({"door": "b"})
	await enter()
	var events := await flush()
	check_equal(events[0]["name"], "app_started")
	check_equal(events[0].get("experiments"), {"door": "b"})
	check_equal(events[1].get("experiments"), {"door": "c"})


func test_what_was_answered_does_not_come_back_with_its_segment() -> void:
	await start({"batch_size": 2, "flush_interval": 100.0})
	await flush()
	server.asked.clear()
	server.is_off = true
	for number: int in 4:
		analytics.track("e%d" % number)
	analytics._write()
	online()
	server.next = [{"route": "/batch", "status": 200, "body": {"accepted": 1, "rejected": [{"index": 1, "code": "event_blocked"}]}}, {"route": "/batch", "status": 500}]
	await flush()
	var answered := server.events().slice(0, 2)
	kill()
	server.asked.clear()
	await start({"flush_interval": 100.0})
	inlet._core.runs.look_again()
	await frames(10)
	var events := await flush()
	for event: Dictionary in answered:
		check(not events.any(func(one: Dictionary) -> bool: return one["eventId"] == event["eventId"]), "%s came back" % event["name"])
	check_equal([_count(events, "e2"), _count(events, "e3")], [1, 1])


func test_options_of_a_wrong_kind_stop_nothing() -> void:
	await start({"standard_events": {"app_started": "no", "app_installed": 0}})
	analytics.track("a")
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started", "a"]))


func test_experiments_of_a_wrong_kind_before_the_first_frame_raise_nothing() -> void:
	var store := StoreFiles.new(FOLDER)
	store.write(Identity.STATE, {"config": ["ghost", "door"], "experiments": {"door": "a"}})
	game()
	analytics.init({"database_id": DATABASE})
	analytics.track("a", {"experiments": "nonsense"})
	analytics.record_experiments({"door": "b"})
	await enter()
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started"]))
	check_equal(drops.map(func(drop: Array) -> String: return drop[0]), ["bounds"])


func test_a_no_before_the_first_frame_writes_the_no_alone() -> void:
	game()
	analytics.init({"database_id": DATABASE})
	analytics.set_attribution("ad")
	analytics.track("early")
	analytics.set_enabled(false)
	await enter()
	await tree.create_timer(0.8).timeout
	check(_opted_out(), "no opt-out")
	check_equal([_installation(), StoreFiles.new(FOLDER).keys(Identity.STATE), StoreFiles.new(FOLDER).keys("events-")], ["", PackedStringArray(), PackedStringArray()])
	check_equal(server.asked, [] as Array[Dictionary])
	analytics.set_enabled(true)
	check_equal(names(await flush()), PackedStringArray(["app_installed", "app_started"]))


func test_off_and_on_before_the_first_frame_say_a_crash_once() -> void:
	game()
	inlet._core.identity.flag_crash({"session_id": "0193f2a4-7c1e-7abc-8def-0123456789ab", "installation_id": "", "kind": "unclean-exit", "at": 1_800_000_000_000}, true)
	analytics.init({"database_id": DATABASE})
	analytics.set_enabled(false)
	analytics.set_enabled(true)
	await enter()
	var events := await flush()
	check_equal([_count(events, "session_crashed"), _count(events, "app_installed"), _count(events, "app_started")], [1, 1, 1], str(names(events)))


func test_two_first_launches_at_once_say_the_install_once() -> void:
	game()
	var first := inlet
	analytics.init({"database_id": DATABASE})
	game()
	var second := inlet
	analytics.init({"database_id": DATABASE})
	tree.root.add_child(first)
	await frames(3)
	tree.root.add_child(second)
	await frames(3)
	await first.analytics.flush()
	await second.analytics.flush()
	check_equal(_count(server.events(), "app_installed"), 1)
	server.asked.clear()
	first.free()
	second.free()
	await start()
	check_equal(_count(await flush(), "app_installed"), 0)


func test_a_window_whose_neighbour_forgot_and_agreed_again_takes_the_new_id() -> void:
	server.is_off = true
	await start()
	analytics.track("of_the_old")
	analytics._write()
	var old := analytics.get_installation_id()
	var other := StoreFiles.new(FOLDER)
	# As the neighbour did: forgot all of it, and agreed again.
	other.remove(Identity.STATE)
	other.remove(Identity.INSTALLATION)
	other.write(Identity.INSTALLATION, {"id": "0193f2a4-7c1e-4abc-8def-0123456789ab"})
	inlet._touch_once()
	check_equal(analytics.get_installation_id(), "0193f2a4-7c1e-4abc-8def-0123456789ab")
	check(not on_disk(old), "the old ID is still there")
	online()
	analytics.track("of_the_new")
	var events := await flush()
	check(not Json.write(events).contains(old), "the old ID left")
	check_equal(_count(events, "of_the_new"), 1)


func test_null_in_a_call_keeps_the_sticky_values_and_close_sends_what_waits() -> void:
	await start({"attribution": "ad", "experiments": {"door": "a"}, "flush_interval": 100.0})
	await flush()
	server.asked.clear()
	analytics.track("a", {"attribution": null, "experiments": null})
	analytics.close()
	check(await until(func() -> bool: return not server.events().is_empty(), 2.0), "close sent nothing")
	await frames(5)
	var event := server.events()[0]
	check_equal([event.get("attribution"), event.get("experiments")], ["ad", {"door": "a"}])
	check_equal(StoreFiles.new(FOLDER).keys("events-"), PackedStringArray())


func test_closed_while_segments_are_read_the_next_init_reads_the_rest() -> void:
	server.is_off = true
	await start()
	for number: int in 250:
		analytics.track("e")
	analytics._write()
	kill()
	await start()
	inlet._core.runs.look_again()
	check(await until(analytics._queue.is_loading), "nothing to read")
	analytics.close()
	await frames(5)
	analytics.init({"database_id": DATABASE})
	await frames(5)
	inlet._core.runs.look_again()
	await frames(10)
	# By themselves, without a `flush` that would read them all.
	check(not analytics._queue.is_loading(), "they are not read")
	online()
	check_equal(_count(await flush(), "e"), 250)


func test_who_comes_back_does_not_wait_for_what_failed_while_there_was_no_network() -> void:
	server.is_off = true
	game()
	check(analytics.init({"database_id": DATABASE}), "init")
	check(inlet.config.init({"database_id": CONFIG}), "init")
	await enter()
	await until(func() -> bool: return not inlet._core.health._pacer.is_open(), 3.0)
	inlet._core.health._pacer.paused(1000.0)
	server.is_off = false
	inlet.config._back(5.0)
	check(await until(func() -> bool: return not server.fetches().is_empty(), 3.0), "config")
	inlet._core.health._is_known = false
	inlet._core.health._capabilities = []
	inlet._core.health._pacer.paused(1000.0)
	analytics._back(5.0)
	analytics._tick()
	check(await until(func() -> bool: return not server.events().is_empty(), 3.0), "analytics")


func test_what_the_game_tracks_as_a_phone_puts_it_away_is_written_and_sent_without_a_frame() -> void:
	await start()
	await frames(20)
	inlet.notification(Node.NOTIFICATION_APPLICATION_FOCUS_OUT)
	analytics.track("focus_lost")
	inlet.notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	# The game's own nodes hear of it after the autoload, and no frame comes any more.
	analytics.track("put_away")
	var kept := ""
	for name: String in DirAccess.get_files_at(FOLDER):
		kept += FileAccess.get_file_as_string(FOLDER + name)
	check(kept.contains("focus_lost") and kept.contains("put_away"), "written")
	inlet.notification(Node.NOTIFICATION_APPLICATION_RESUMED)
	analytics.track("back_again")
	check(await until(func() -> bool: return analytics._queue.items.is_empty()), "all of it leaves")


func test_a_freed_hook_and_an_option_that_is_not_there_are_said_once() -> void:
	var console := preload("res://tests/console.gd").new()
	OS.add_logger(console)
	await start()
	var scene := Label.new()
	analytics.before_send = scene.set_text
	scene.free()
	analytics.track("a", {"level": 3})
	analytics.track("b", {"level": 4})
	OS.remove_logger(console)
	check_equal(Array(console.warnings).filter(func(one: String) -> bool: return one.contains("analytics before_send belongs")).size(), 1, str(console.warnings))
	check_equal(Array(console.warnings).filter(func(one: String) -> bool: return one.contains("analytics.track has no option level")).size(), 1, str(console.warnings))
