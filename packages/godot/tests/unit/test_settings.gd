extends "res://tests/test_case.gd"
## The settings, and how the autoload starts what they name, tells it of the game, and stops it.

const Console := preload("res://tests/console.gd")
const Core := preload("res://addons/inlet/core/core.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Probe := preload("res://tests/probe_module.gd")
const Settings := preload("res://addons/inlet/core/settings.gd")
const FOLDER := "user://inlet-editor/"

var console := Console.new()
var _set: PackedStringArray = []
var _nodes: Array[Node] = []


func before() -> void:
	OS.add_logger(console)
	_clean()


func after() -> void:
	for node: Node in _nodes:
		if is_instance_valid(node):
			node.free()
	for name: String in _set:
		ProjectSettings.set_setting("inlet/" + name, null)
	OS.remove_logger(console)
	_clean()


func _clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)
		DirAccess.remove_absolute(FOLDER)


func _configure(settings: Dictionary) -> void:
	for name: String in settings:
		ProjectSettings.set_setting("inlet/" + name, settings[name])
		_set.append(name)


func _inlet() -> Inlet:
	var inlet := Inlet.new()
	_nodes.append(inlet)
	return inlet


func _probe(inlet: Inlet, name: StringName) -> Probe:
	var probe := Probe.new(inlet._core, name)
	inlet._modules.append(probe)
	return probe


const RIGHT := {"base_url": "http://127.0.0.1:9/", "publishable_key": "ipk_abc", "crash/database_id": "cdb_123456789012"}


func test_a_setting_for_a_feature_tag_wins_over_the_plain_one() -> void:
	_configure({"crash/database_id.debug": "cdb_of_debug", "crash/channel": "beta", "crash/channel.nothing": "none"})
	check_equal(Settings.of(&"crash")["database_id"], "cdb_of_debug")
	_configure({"crash/database_id": "cdb_of_release"})
	check_equal(Settings.of(&"crash")["database_id"], "cdb_of_debug")
	check_equal(Settings.of(&"crash")["channel"], "beta")
	check_equal(console.warnings, PackedStringArray())


func test_a_setting_of_another_kind_is_its_default() -> void:
	_configure({"crash/enabled": "yes", "analytics/session_timeout_minutes": 45.0})
	check_equal(Settings.of(&"crash")["enabled"], true)
	check_equal(Settings.of(&"analytics")["session_timeout_minutes"], 45)


func test_a_secret_key_an_empty_version_and_a_wrong_prefix_start_nothing_and_say_why_once() -> void:
	var version: String = ProjectSettings.get_setting("application/config/version")
	for wrong: Array in [
		[{"publishable_key": "isk_abc"}, "a secret key"], [{"publishable_key": ""}, "a publishable client key"], [{"base_url": ""}, "the address of your Inlet"],
		[{"base_url": "ftp://x"}, "not an address"], [{"base_url": "https://x y"}, "not an address"], [{"base_url": "https://x:65536"}, "not an address"], [{"base_url": "https://x:0"}, "not an address"],
		[{"base_url": "https://x.example/v1"}, "without /v1"], [{"base_url": "https://x.example/inlet/v1/"}, "without /v1"], [{"crash/database_id": "adb_123456789012"}, "crash does not start: it needs the ID of its database, which begins with cdb_"], [{}, "it needs a version"],
	]:
		var settings: Dictionary = wrong[0]
		_configure(RIGHT.merged(settings, true))
		if settings.is_empty():
			ProjectSettings.set_setting("application/config/version", "")
		console.errors.clear()
		var inlet := _inlet()
		var probe := _probe(inlet, &"crash")
		var others: Array[Probe] = [_probe(inlet, &"analytics"), _probe(inlet, &"config"), _probe(inlet, &"feedback"), _probe(inlet, &"support")]
		inlet._start_those_with_a_database()
		check_equal(probe.init(), false)
		# What is wrong with all of them is said once, for all of them.
		if not settings.has("crash/database_id"):
			for other: Probe in others:
				check_equal(other.init({"database_id": Settings.PREFIXES[other._name] + "123456789012"}), false)
				check_equal(other.told, PackedStringArray())
		check_equal(probe.told, PackedStringArray())
		check_equal(console.errors.size(), 1, str(wrong))
		var said: String = wrong[1]
		check("".join(console.errors).contains(said) and "".join(console.errors).contains("crash does") == settings.has("crash/database_id"), "".join(console.errors))
		check(not "".join(console.errors).contains("isk_abc"), "it does not repeat the key")
	ProjectSettings.set_setting("application/config/version", version)


func test_a_module_is_told_what_happens_to_the_game() -> void:
	_configure(RIGHT)
	var inlet := _inlet()
	var probe := _probe(inlet, &"crash")
	var other := _probe(inlet, &"feedback")
	inlet._start_those_with_a_database()
	check_equal(probe.told, PackedStringArray(["start"]))
	check(not DirAccess.dir_exists_absolute(FOLDER), "nothing is written before the first frame")
	tree.root.add_child(inlet)
	await frames(8)
	check_equal(probe.told, PackedStringArray(["start", "first frame", "runs"]))
	check_equal(inlet._core.store.keys("run-").size(), 1)
	# Started by the game later: the feedback module has no ID in the settings.
	check(other.init({"database_id": "fdb_123456789012", "timeout": 5}), "started")
	check_equal(other.options()["timeout"], 5.0)
	check_equal(other.told, PackedStringArray(["start"]))
	await frames(3)
	check_equal(other.told, PackedStringArray(["start", "first frame", "runs"]))
	probe.told.clear()
	inlet.notification(Node.NOTIFICATION_APPLICATION_FOCUS_OUT)
	inlet.notification(Node.NOTIFICATION_APPLICATION_FOCUS_IN)
	inlet.notification(Node.NOTIFICATION_APPLICATION_FOCUS_OUT)
	inlet._core.identity.forget()
	await inlet.flush(2.0)
	probe.close()
	inlet.notification(Node.NOTIFICATION_APPLICATION_FOCUS_IN)
	check_equal(probe.told, PackedStringArray(["away, may send", "back", "away", "forget", "send all", "sent", "close"]))
	other.told.clear()
	inlet.free()
	check_equal(other.told, PackedStringArray(["leave"]))
	check_equal(Core.StoreFiles.new(FOLDER).keys("run-"), PackedStringArray())


func test_an_id_in_the_settings_and_the_rest_in_code_says_nothing_wrong() -> void:
	_configure({"crash/database_id": "cdb_123456789012"})
	var inlet := _inlet()
	var probe := _probe(inlet, &"crash")
	inlet._start_those_with_a_database()
	check(inlet.setup({"base_url": "http://127.0.0.1:9", "publishable_key": "ipk_a"}), "accepted")
	tree.root.add_child(inlet)
	await frames(8)
	check_equal(probe.told, PackedStringArray(["start", "first frame", "runs"]))
	check_equal(console.errors, PackedStringArray())
	# Without `setup`, it is said at the first frame.
	var other := _inlet()
	_probe(other, &"crash")
	tree.root.add_child(other)
	await frames(2)
	check_equal(console.errors.size(), 1)


func test_a_module_that_has_not_started_is_told_to_forget() -> void:
	var inlet := _inlet()
	var probe := _probe(inlet, &"crash")
	inlet._core.identity.forget()
	check_equal(probe.told, PackedStringArray(["forget"]))


func test_a_game_that_quits_before_its_first_frame_loses_nothing() -> void:
	_configure(RIGHT)
	var inlet := _inlet()
	var probe := _probe(inlet, &"crash")
	inlet._start_those_with_a_database()
	tree.root.add_child(inlet)
	inlet._core.store.write("report-x", {"n": 1})
	inlet.free()
	check_equal(probe.told, PackedStringArray(["start", "first frame", "leave"]))
	check_equal(Core.StoreFiles.new(FOLDER).keys(""), PackedStringArray(["report-x"]))


func test_a_setup_that_is_refused_is_said_once() -> void:
	_configure({"crash/database_id": "cdb_123456789012"})
	var inlet := _inlet()
	_probe(inlet, &"crash")
	check_equal(inlet.setup({"base_url": "https://x.example", "publishable_key": "isk_abc"}), false)
	tree.root.add_child(inlet)
	await frames(2)
	check_equal(console.errors.size(), 1, str(console.errors))


func test_a_flush_before_the_first_frame_waits_for_it() -> void:
	_configure(RIGHT)
	var inlet := _inlet()
	var probe := _probe(inlet, &"crash")
	inlet._start_those_with_a_database()
	tree.root.add_child(inlet)
	# As in the `_ready` of the first scene.
	var began := Time.get_ticks_msec()
	await inlet.flush(3.0)
	check_equal(probe.told, PackedStringArray(["start", "first frame", "runs", "send all", "sent"]))
	check(Time.get_ticks_msec() - began < 2000, "it waited for its whole time")
	# And no longer than it was told to, also when it is never in the tree.
	var other := _inlet()
	began = Time.get_ticks_msec()
	var ask := func() -> void: await other.flush(0.05)
	ask.call()
	tree.root.add_child(other)
	other.get_tree().process_frame.disconnect(other._first_frame)
	await other.flush(0.1)
	check(Time.get_ticks_msec() - began < 1000, "it ended")


## Five modules look at the folder at the same moments: one a frame, and the folder once.
func test_the_modules_look_one_in_each_frame() -> void:
	_configure(RIGHT)
	var inlet := _inlet()
	inlet._modules.clear()
	var probes: Array[Probe] = []
	for name: StringName in Settings.PREFIXES:
		probes.append(_probe(inlet, name))
		check(probes[-1].init({"database_id": Settings.PREFIXES[name] + "123456789012"}), "started")
	tree.root.add_child(inlet)
	var told := func() -> int:
		return probes.filter(func(probe: Probe) -> bool: return probe.told.has("runs")).size()
	await frames(1)
	var most := 0
	for _i: int in 8:
		var before_it: int = told.call()
		await frames(1)
		var now: int = told.call()
		most = maxi(most, now - before_it)
	check_equal([told.call(), most], [5, 1])
	check(not inlet._core.store.is_shared, "what the folder holds is looked at again")
	for probe: Probe in probes:
		probe.told.clear()
	inlet._look_again(false)
	check_equal(told.call(), 0)
	check(await until(func() -> bool: return told.call() == 5), "the second look")


func test_init_again_keeps_the_first_options_and_after_close_takes_others() -> void:
	_configure(RIGHT)
	var probe := _probe(_inlet(), &"crash")
	check_equal(probe.ping(), false)
	check_equal(probe.ping(), false)
	check_equal(console.warnings.size(), 1)
	check(probe.init({"channel": "a", "nonsense": 1, "enabled": "no", "identity": 0, "before_send": probe.ping}), "started")
	check_equal(console.warnings.size(), 4)
	check_equal(probe.options()["before_send"], probe.ping)
	check_equal(probe.options()["identity"], true)
	check(probe.init({"channel": "b"}), "true again")
	check_equal(probe.options()["channel"], "a")
	check_equal(probe.options()["enabled"], true)
	check(probe.ping(), "started")
	probe.close()
	check(probe.init({"channel": "b"}), "started")
	check_equal(probe.options()["channel"], "b")


func test_setup_in_code_wins_over_the_settings() -> void:
	_configure({"auto_start": false, "base_url": "https://settings.example", "publishable_key": "ipk_settings"})
	var inlet := _inlet()
	check_equal(inlet.setup({"publishable_key": "isk_x"}), false)
	check(inlet.setup({"base_url": "https://code.example/inlet/", "version": "7", "build": "8"}), "accepted")
	check_equal(inlet._core.common["base_url"], "https://code.example/inlet")
	check_equal(inlet._core.common["publishable_key"], "ipk_settings")
	check_equal(inlet._core.runs.release, {"version": "7", "build": "8"})


func test_a_call_from_another_thread_is_refused_with_a_warning() -> void:
	_configure(RIGHT)
	var probe := _probe(_inlet(), &"crash")
	probe.init()
	var thread := Thread.new()
	thread.start(probe.ping)
	check_equal(thread.wait_to_finish(), false)
	await frames(2)
	check("".join(console.warnings).contains("another thread"), "".join(console.warnings))


func _press(motion: float = -1.0) -> void:
	var event: InputEvent
	if motion >= 0.0:
		var stick := InputEventJoypadMotion.new()
		stick.axis_value = motion
		event = stick
	else:
		var key := InputEventKey.new()
		key.keycode = KEY_A
		key.pressed = true
		event = key
	Input.parse_input_event(event)
	Input.flush_buffered_events()


## A menu in front of the game, which lets nothing through.
class Menu:
	extends Control
	var dealt_with := 0

	func _input(_event: InputEvent) -> void:
		dealt_with += 1
		get_viewport().set_input_as_handled()


func _playing() -> Inlet:
	_configure(RIGHT)
	var inlet := _inlet()
	_probe(inlet, &"crash")
	inlet._start_those_with_a_database()
	tree.root.add_child(inlet)
	await frames(2)
	inlet._core.identity.session_timeout = 0.5
	return inlet


func test_input_that_a_menu_has_dealt_with_extends_the_session() -> void:
	var inlet: Inlet = await _playing()
	var menu := Menu.new()
	_nodes.append(menu)
	tree.root.add_child(menu)
	var session := inlet._core.identity.session_id(true)
	for _i: int in 5:
		await tree.create_timer(0.3).timeout
		_press()
	check(menu.dealt_with >= 5, "the menu had it")
	check_equal(inlet._core.identity.peek_session_id(), session)


func test_a_stick_at_a_third_of_its_course_does_not() -> void:
	var inlet: Inlet = await _playing()
	inlet._core.identity.session_id(true)
	for _i: int in 3:
		await tree.create_timer(0.2).timeout
		_press(0.33)
	check_equal(inlet._core.identity.peek_session_id(), "")
	_press(0.9)
	check(inlet._core.identity.peek_session_id() != "", "far enough, it begins another")


func test_a_frame_in_which_nothing_waits_has_no_work() -> void:
	var inlet: Inlet = await _playing()
	check(not inlet.is_processing() and not inlet.is_physics_processing() and not inlet.is_processing_input(), "nothing is called at each frame")
	for child: Node in inlet.get_children():
		check(false, "a child: " + child.name)


func test_a_project_without_a_module_writes_nothing() -> void:
	var inlet := _inlet()
	tree.root.add_child(inlet)
	await frames(3)
	inlet.free()
	check(not DirAccess.dir_exists_absolute(FOLDER), "no folder")
	check_equal(console.errors, PackedStringArray())
