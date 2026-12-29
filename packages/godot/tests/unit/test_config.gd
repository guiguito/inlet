extends "res://tests/analytics_case.gd"
## The config module (GD-060 to GD-064, RC-110 to RC-122, RC-129).

const Identity := preload("res://addons/inlet/core/identity.gd")
const DEFAULTS := {"boss_health": 300, "drop_rate": 2.5, "shop_open": false, "greeting": "hi", "waves": {"first": [1]}}

var config: InletConfig
var updates: Array[Array] = []
var failures_heard: Array[Array] = []


static func answer(values: Dictionary, more: Dictionary = {}) -> Dictionary:
	return {"version": 1, "values": values, "experiments": {}, "live": [], "etag": str(values.hash()), "refreshIntervalSeconds": 3600, "warnings": []}.merged(more, true)


## A run, its config module started and, with `enter`, past its first frames.
func run(options: Dictionary = {}, is_entered: bool = true, version: String = "1.0.0") -> void:
	game()
	inlet._core.common["version"] = version
	config = inlet.config
	config.updated.connect(func(activated: PackedStringArray, staged: PackedStringArray) -> void: updates.append([activated, staged]))
	config.failed.connect(func(reason: String, detail: Variant) -> void: failures_heard.append([reason, detail]))
	check(config.init({"database_id": CONFIG, "defaults": DEFAULTS}.merged(options, true)), "init")
	if is_entered:
		await enter()


## The run that was before has an answer and it is on the device.
func seed_answer(values: Dictionary, more: Dictionary = {}) -> void:
	server.config = answer(values, more)
	await run()
	check(await config.ready(), "no answer")
	await frames(3)
	inlet.free()
	server.asked.clear()
	updates.clear()


func test_the_first_answer_applies_at_once_only_when_nothing_was_read() -> void:
	server.config = answer({"boss_health": 240, "extra": "x"})
	await run({}, false)
	check_equal(config.get_details("boss_health")["source"], "default")
	# That was a read: the answer of this launch waits.
	await enter()
	check_equal(await config.ready(), false)
	check_equal(config.get_int("boss_health"), 300)
	check_equal(updates, [[PackedStringArray(), PackedStringArray(["boss_health", "extra"])]] as Array[Array])
	check_equal(config.activate(), PackedStringArray(["boss_health", "extra"]))
	check_equal(config.get_int("boss_health"), 240)
	check_equal(config.activate(), PackedStringArray())
	inlet.free()
	clean()
	# Nothing read: at once, and asking `ready` is not reading.
	server.config = answer({"boss_health": 240})
	await run()
	check_equal(await config.ready(), true)
	var details := config.get_details("boss_health")
	check_equal([details["value"], details["source"], details["version"], details["stale"]], [240, "remote", 1, false])


func test_the_next_launch_starts_on_the_answer_that_waited() -> void:
	await seed_answer({"boss_health": 240})
	server.config = answer({"boss_health": 100}, {"version": 2})
	await run({}, false)
	var first := config.get_details("boss_health")
	check_equal([first["value"], first["source"], first["stale"]], [240, "remote", true])
	await enter()
	check_equal(await config.ready(), false)
	check_equal(config.get_int("boss_health"), 240)
	await frames(3)
	inlet.free()
	server.is_off = true
	await run()
	check_equal(config.get_int("boss_health"), 100)


func test_a_live_parameter_changes_during_the_launch_and_the_others_do_not() -> void:
	await seed_answer({"boss_health": 240, "shop_open": true, "greeting": "a"}, {"live": ["shop_open", "greeting"]})
	await run({}, false)
	config.get_bool("shop_open")
	server.config = answer({"boss_health": 100, "shop_open": false}, {"version": 2, "live": ["shop_open"], "experiments": {"door": "b"}})
	await enter()
	check_equal(await config.ready(), false)
	check_equal(config.get_bool("shop_open", true), false)
	check_equal(config.get_int("boss_health"), 240)
	check_equal(config.get_string("greeting", "gone"), "hi", "live, and removed")
	check_equal(config.get_details("shop_open")["version"], 2)
	check_equal(config.get_details("boss_health")["version"], 1)
	check_equal(config.get_experiments(), {})
	check(updates.has([PackedStringArray(["shop_open", "greeting"]), PackedStringArray()]), str(updates))
	check(updates.has([PackedStringArray(), PackedStringArray(["boss_health"])]), str(updates))
	check_equal(config.activate(), PackedStringArray(["boss_health"]))
	check_equal(config.get_experiments(), {"door": "b"})


func test_immediate_activation_applies_every_answer() -> void:
	await seed_answer({"boss_health": 240})
	server.config = answer({"boss_health": 100}, {"version": 2})
	ProjectSettings.set_setting("inlet/config/activation", "immediate")
	await run({}, false)
	config.get_all()
	await enter()
	check_equal(await config.ready(), true)
	check_equal(config.get_int("boss_health"), 100)


func test_an_unpublication_is_activated_on_arrival() -> void:
	await seed_answer({"boss_health": 240})
	server.config = answer({}, {"version": null, "etag": "none"})
	await run({}, false)
	check_equal(config.get_int("boss_health"), 240)
	await enter()
	await config.ready()
	check_equal([config.get_int("boss_health"), config.get_details("boss_health")["source"]], [300, "default"])


func test_an_answer_for_another_version_or_user_is_not_used() -> void:
	await seed_answer({"boss_health": 240})
	server.is_off = true
	await run({}, true, "1.1.0")
	check_equal(config.get_int("boss_health"), 300)
	inlet.free()
	await run({"user_id": "u1"})
	check_equal(config.get_int("boss_health"), 300)
	inlet.free()
	# Said by the `_ready` of an autoload, before the first fetch.
	await run({}, false)
	inlet.set_user_id("u1")
	await enter()
	check_equal(config.get_int("boss_health"), 300)


func test_a_change_of_user_drops_what_waits_and_applies_its_answer_at_once() -> void:
	server.config = answer({"boss_health": 240})
	await run()
	await config.ready()
	config.get_all()
	server.config = answer({"boss_health": 100}, {"version": 2})
	await config.refresh()
	check_equal(config.get_int("boss_health"), 240)
	server.config = answer({"boss_health": 7}, {"version": 2})
	server.asked.clear()
	inlet.set_user_id("u1")
	check_equal(config.activate(), PackedStringArray(), "what waited is gone")
	check(await until(func() -> bool: return config.get_int("boss_health") == 7, 3.0), "not asked, or not applied")
	check_equal(server.fetches().size(), 1)
	check_equal(server.fetches()[0]["userId"], "u1")


func test_an_answer_after_the_user_changed_is_dropped() -> void:
	server.config = answer({"boss_health": 240})
	server.slow = 0.3
	await run()
	await frames(2)
	inlet.set_user_id("u2")
	await config.ready()
	var bodies := server.fetches()
	check_equal(bodies.size(), 2)
	check_equal(bodies[1].get("userId"), "u2")


func test_what_is_sent() -> void:
	server.config = answer({"boss_health": 1})
	await run({"locale": "fr_CA", "attributes": {"level": 3, "pro": true, "not a key": 1, "long": "x".repeat(300)}})
	await config.ready()
	var body := server.fetches()[0]
	check_equal(body["attributes"], {"level": 3, "pro": true})
	check_equal(body["app"], {"version": "1.0.0"})
	check_equal(body["locale"], "fr-CA")
	check_equal(body["sdk"], {"name": "inlet-godot", "version": "0.1.0"})
	check_equal(body["installationId"], config.get_installation_id())
	check(not body.has("etag") and not body.has("userId") and not body.has("country"), str(body.keys()))
	server.asked.clear()
	config.set_attributes({"level": null, "zone": "a"})
	config.set_attributes({"zone": "b"})
	await until(func() -> bool: return not server.fetches().is_empty(), 3.0)
	await frames(10)
	check_equal(server.fetches().size(), 1)
	check_equal(server.fetches()[0]["attributes"], {"pro": true, "zone": "b"})
	check(server.fetches()[0].has("etag"), "no etag")


func test_get_value_and_get_int_for_a_remote_five_and_a_half() -> void:
	server.config = answer({"boss_health": 5, "drop_rate": 4, "extra": 5.0})
	await run()
	await config.ready()
	check_equal(config.get_value("boss_health"), 5)
	check_equal(config.get_int("boss_health"), 5)
	check_equal(config.get_number("boss_health"), 5.0)
	check_equal(config.get_value("drop_rate"), 4.0)
	check_equal(config.get_value("extra"), 5)
	server.config = answer({"boss_health": 5.5}, {"version": 2})
	await config.refresh(true)
	check_equal(config.get_value("boss_health"), 5.5)
	check_equal(config.get_int("boss_health"), 300)
	check_equal(config.get_int("boss_health"), 300)
	check_equal(failures_heard, [["type-mismatch", {"key": "boss_health", "version": 2, "expected": "integer", "received": "number"}]] as Array[Array])
	check_equal(config.get_string("boss_health", "s"), "s")
	check_equal(config.get_value("nothing"), null)
	check_equal(config.get_int("nothing", 4), 4)


func test_the_defaults_of_a_file_and_values_are_read_only() -> void:
	var file := FileAccess.open("user://defaults.json", FileAccess.WRITE)
	file.store_string('{"boss_health": 3, "waves": {"first": [1, 2]}}')
	file.close()
	server.config = answer({"boss_health": 5.5, "waves": {"first": [3]}})
	await run({"defaults": "user://defaults.json"}, false)
	check_equal(config.get_value("boss_health"), 3)
	check_equal(config.get_int("boss_health"), 3)
	var waves: Dictionary = config.get_json("waves")
	var first: Array = waves["first"]
	check(waves.is_read_only() and first.is_read_only(), "the default can be changed")
	config.close()
	await run()
	await config.ready()
	var remote: Dictionary = config.get_json("waves")
	check(remote.is_read_only(), "the value can be changed")
	DirAccess.remove_absolute("user://defaults.json")


func test_ready_is_a_boolean_and_ends_when_the_module_closes() -> void:
	server.slow = 1.0
	await run()
	check_equal(await config.ready(0.05), false)
	var results: Array = []
	var wait := func() -> void: results.append(await config.ready(30.0))
	wait.call()
	var refresh := func() -> void: results.append(await config.refresh())
	refresh.call()
	config.close()
	await frames(2)
	check_equal(results, [false, false])
	check_equal(config.get_int("boss_health", 1), 300)
	await tree.create_timer(1.2).timeout
	check_equal(failures_heard, [] as Array[Array])


func test_a_failure_keeps_the_values_and_is_said() -> void:
	await seed_answer({"boss_health": 240})
	for case: Array in [[{"status": 500}, "network"], [{"status": 0, "reason": "timeout"}, "timeout"], [{"status": 429, "retry_after": 60.0}, "rate-limited"]]:
		server.next = [case[0]]
		await run()
		check_equal(await config.ready(), false)
		check_equal(failures_heard[-1][0], case[1])
		check_equal(config.get_int("boss_health"), 240)
		inlet.free()
	server.next = [{"status": 401, "body": {"error": {"code": "invalid_key"}}}]
	await run()
	await config.ready()
	server.asked.clear()
	check_equal(await config.refresh(), false)
	check_equal(server.asked.size(), 0, "asked again after a refusal")
	check_equal(failures_heard[-1], ["refused", {"status": 401, "code": "invalid_key"}])
	inlet.free()
	server.capabilities = ["crash"]
	await run()
	await config.ready()
	check_equal(failures_heard[-1][0], "capability-missing")
	check_equal(server.asked.size(), 0)


func test_the_installation_of_the_config_module() -> void:
	ProjectSettings.set_setting("inlet/config/installation_id", false)
	await run()
	await config.ready()
	check(not server.fetches()[0].has("installationId"), "sent although off")
	check_equal(config.get_installation_id(), "")
	check(StoreFiles.new(FOLDER).read(Identity.INSTALLATION).is_empty(), "made although off")
	config.set_installation_id_enabled(true)
	await until(func() -> bool: return server.fetches().size() == 2, 3.0)
	var id := config.get_installation_id()
	check_equal(server.fetches()[1]["installationId"], id)
	config.set_installation_id_enabled(false)
	check(not on_disk(id), "it is still there")
	await until(func() -> bool: return server.fetches().size() == 3, 3.0)
	check(not server.fetches()[2].has("installationId"), "sent although off")
	# While analytics is on it stays, and is not sent by config.
	analytics.init({"database_id": DATABASE})
	var shared := analytics.get_installation_id()
	config.set_installation_id_enabled(false)
	check_equal(analytics.get_installation_id(), shared)
	check_equal(config.get_installation_id(), "")
	# Starting off deletes nothing: a game that asked first says yes again at every launch.
	await frames(3)
	inlet.free()
	await run()
	check_equal(StoreFiles.new(FOLDER).read(Identity.INSTALLATION)["id"], shared)


func test_after_forgetting_and_a_no_to_config_no_file_has_the_id() -> void:
	server.config = answer({"boss_health": 240})
	await run()
	analytics.init({"database_id": DATABASE})
	await config.ready()
	await flush()
	var id := analytics.get_installation_id()
	check_equal(config.get_installation_id(), id)
	analytics.set_enabled(false, true)
	config.set_installation_id_enabled(false)
	await frames(10)
	check(not on_disk(id), "still on the device")
	config.set_installation_id_enabled(true)
	check(config.get_installation_id() not in ["", id], "the same")


func test_events_carry_the_experiments_of_the_config_but_for_those_the_game_set() -> void:
	await seed_answer({"boss_health": 240}, {"experiments": {"door": "a", "boss": "big"}})
	server.config = answer({"boss_health": 240}, {"experiments": {"door": "a", "boss": "big"}, "etag": "same"})
	await run({}, false)
	analytics.init({"database_id": DATABASE, "experiments": {"boss": "mine"}})
	await enter()
	await config.ready()
	analytics.track("a")
	var events := await flush()
	for event: Dictionary in events:
		check_equal(event["experiments"], {"door": "a", "boss": "mine"}, str(event["name"]))
	# The answer no longer carries it: cleared, and the game's own stays.
	server.config = answer({"boss_health": 1}, {"version": 2})
	await config.refresh(true)
	analytics.track("b")
	events = await flush()
	check_equal(events[-1]["experiments"], {"boss": "mine"})


func test_analytics_that_is_enabled_later_records_them() -> void:
	ProjectSettings.set_setting("inlet/analytics/enabled", false)
	server.config = answer({"boss_health": 240}, {"experiments": {"door": "a"}})
	await run()
	analytics.init({"database_id": DATABASE})
	await config.ready()
	await frames(2)
	analytics.set_enabled(true)
	var events := await flush()
	check_equal(events[0]["experiments"], {"door": "a"})


func test_a_phone_back_after_half_an_hour_is_a_launch() -> void:
	server.config = answer({"boss_health": 240})
	await run()
	await config.ready()
	config.get_all()
	server.config = answer({"boss_health": 100}, {"version": 2})
	await config.refresh()
	server.config = answer({"boss_health": 5}, {"version": 3})
	server.asked.clear()
	config._is_mobile = true
	config._away(false)
	config._back(1799.0)
	await frames(3)
	check_equal([server.asked.size(), config.get_int("boss_health")], [0, 240])
	server.slow = 0.2
	config._back(1800.0)
	# What waited is active, and the first answer of the new launch comes after that read: it waits.
	check_equal(config.get_int("boss_health"), 100)
	check(await until(func() -> bool: return not server.fetches().is_empty(), 2.0), "no fetch")
	await frames(3)
	check_equal(config.get_int("boss_health"), 100)
	check_equal(config.activate(), PackedStringArray(["boss_health"]))


func test_a_web_page_fetched_a_moment_ago_is_not_asked_again() -> void:
	await seed_answer({"boss_health": 240})
	await run({}, false)
	config._is_shared = true
	await enter()
	check_equal(await config.ready(), true)
	check_equal(server.asked.size(), 0)


func test_a_stored_answer_that_was_tampered_with_is_read_without_an_error() -> void:
	await seed_answer({"boss_health": 240})
	var store := StoreFiles.new(FOLDER)
	var key := store.keys("config-")[0]
	var record := store.read(key)
	var active: Dictionary = record["active"]
	active["from"] = {"boss_health": "nonsense"}
	store.write(key, record, true)
	server.is_off = true
	await run()
	check_equal(config.get_int("boss_health"), 240)


func test_a_user_set_after_a_read_and_before_the_first_frame_gets_their_values() -> void:
	await seed_answer({"boss_health": 240})
	server.config = answer({"boss_health": 5}, {"version": 2})
	await run({}, false)
	config.get_int("boss_health")
	inlet.set_user_id("u1")
	await enter()
	await config.ready()
	check_equal(config.get_int("boss_health"), 5)


func _write_record(change: Callable) -> void:
	var store := StoreFiles.new(FOLDER)
	var key := store.keys("config-")[0]
	var record := store.read(key)
	change.call(record)
	store.write(key, record, true)


func test_an_answer_that_waits_for_another_user_is_never_activated() -> void:
	await seed_answer({"boss_health": 240})
	_write_record(func(record: Dictionary) -> void:
		var active: Dictionary = record["active"]
		var staged := active.duplicate(true)
		active["owner"] = InletConfig._owner_of("u1")
		staged.merge({"owner": InletConfig._owner_of("u2"), "etag": "theirs", "values": {"boss_health": 666}}, true)
		record["staged"] = staged)
	server.is_off = true
	await run({"user_id": "u1"})
	check_equal(config.activate(), PackedStringArray())
	check_equal(config.get_int("boss_health"), 240)


func test_a_return_after_a_launch_fetch_that_failed_fetches_at_once() -> void:
	await seed_answer({"boss_health": 240})
	server.next = [{"status": 500}]
	await run()
	await config.ready()
	server.asked.clear()
	server.config = answer({"boss_health": 5}, {"version": 2})
	config._is_mobile = true
	config._away(false)
	config._back(2.0)
	check(await until(func() -> bool: return not server.fetches().is_empty(), 1.0), "no fetch")


func test_refresh_before_the_first_frame_is_true_and_fresh_when_nothing_changed() -> void:
	await seed_answer({"boss_health": 240})
	server.next = [{"status": 200, "body": {"notModified": true, "refreshIntervalSeconds": 3600}}]
	await run({}, false)
	var results: Array = []
	var go := func() -> void:
		var is_ok := await config.refresh()
		results.append_array([is_ok, config.get_details("boss_health")["stale"]])
	go.call()
	await enter()
	await frames(5)
	check_equal(results, [true, false])


func test_stored_values_of_a_wrong_type_raise_nothing() -> void:
	await seed_answer({"boss_health": 240})
	_write_record(func(record: Dictionary) -> void:
		record["v"] = "1"
		record["interval"] = "soon"
		record["fetched_at"] = [])
	server.is_off = true
	await run()
	check_equal(config.get_int("boss_health"), 300)
	inlet.free()
	_write_record(func(record: Dictionary) -> void:
		record["v"] = 1
		var active: Dictionary = record["active"]
		active["owner"] = 5
		active["app"] = "no")
	await run({}, false)
	inlet.set_user_id("u1")
	await enter()
	check_equal(config.get_int("boss_health"), 300)
	inlet.free()
	server.is_off = false
	server.next = [{"status": 200, "body": {"notModified": "yes", "etag": "e", "values": {}}}]
	await run()
	await config.ready()
	check_equal(config.get_int("boss_health"), 300)


func test_a_clock_set_back_delays_no_refresh() -> void:
	server.config = answer({"boss_health": 240})
	await run()
	await config.ready()
	var clock := preload("res://tests/fake_clock.gd").new()
	clock.ms = int(Time.get_unix_time_from_system() * 1000.0) - 36_000_000
	clock.seconds = Time.get_ticks_msec() / 1000.0
	inlet._core.clock = clock
	config._away(false)
	config._back(1.0)
	check(config._next_in <= 3600.0, "asked again in %s s" % config._next_in)


func test_on_a_computer_it_goes_on_while_the_window_is_not_minimised() -> void:
	server.config = answer({"boss_health": 240})
	await run()
	await config.ready()
	var armed := config._timer
	config._away(false)
	check_equal(config._timer, armed, "the refresh was stopped at the loss of the focus")
	server.asked.clear()
	config._is_minimised = func() -> bool: return true
	config._due_at = 0.0
	config._due(config._timer)
	await frames(5)
	check_equal(server.asked.size(), 0, "asked while minimised")
	config._is_minimised = func() -> bool: return false
	config._due_at = 0.0
	config._due(config._timer)
	check(await until(func() -> bool: return not server.fetches().is_empty(), 1.0), "no fetch")


func test_a_string_name_default_takes_the_remote_text() -> void:
	server.config = answer({"greeting": "yo"})
	await run({"defaults": {"greeting": &"hi"}})
	await config.ready()
	check_equal(config.get_string("greeting"), "yo")


func test_reads_go_on_answering_after_close() -> void:
	server.config = answer({"boss_health": 240}, {"experiments": {"door": "a"}})
	await run()
	await config.ready()
	config.close()
	check_equal([config.get_int("boss_health"), config.get_value("boss_health"), config.get_experiments()], [240, 240, {"door": "a"}])
	check_equal(config.get_all()["boss_health"], 240)
	check_equal(config.get_details("boss_health")["source"], "remote")


func test_no_user_id_is_kept_on_the_device() -> void:
	server.config = answer({"boss_health": 240})
	await run({"user_id": "alice-42@example.com"})
	await config.ready()
	await frames(3)
	check(not on_disk("alice-42"), "the ID is in the clear")
	inlet.set_user_id(null)
	await until(func() -> bool: return server.fetches().size() == 2, 3.0)
	await frames(3)
	check(not on_disk("alice-42"), "still there after a sign-out")
	# And the answer is still theirs alone.
	inlet.set_user_id("alice-42@example.com")
	await config.refresh(true)
	await frames(3)
	inlet.free()
	server.is_off = true
	await run({"user_id": "alice-42@example.com"})
	check_equal(config.get_int("boss_health"), 240)
	inlet.free()
	await run({"user_id": "somebody"})
	check_equal(config.get_int("boss_health"), 300)


func test_an_interval_from_a_server_has_an_upper_limit_and_refresh_leaves_one_timer() -> void:
	server.config = answer({"boss_health": 240}, {"refreshIntervalSeconds": 1_000_000_000})
	await run()
	await config.ready()
	check_equal(config._interval(), 1440.0 * 60.0)
	var timer := config._timer
	for _i: int in 5:
		await config.refresh()
	check_equal(config._timer, timer, "a timer for each refresh")


## GD-100: what each read gives for a remote value and a default of each type, as `inlet-sdk` answers.
func test_the_examples_of_the_types_of_config_values() -> void:
	await run({}, false)
	for example: Dictionary in examples("config"):
		var given: Dictionary = Json.read(Json.write(example["in"]))
		config._defaults_given = Json.dictionary_of(given, "defaults")
		config._active = {"version": 1, "values": Json.dictionary_of(given, "values"), "fetched_at": 0}
		var expected: Dictionary = Json.read(Json.write(example["out"]))
		var got := {
			"value": config.get_value("key"), "source": config.get_details("key")["source"], "bool": config.get_bool("key"),
			"number": config.get_number("key"), "string": config.get_string("key"), "json": config.get_json("key"),
		}
		check_equal(Json.read(Json.write(got)), expected, str(example["name"]))
