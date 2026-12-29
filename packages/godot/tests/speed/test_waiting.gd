extends "res://tests/test_case.gd"
## The frames of a game whose five modules have everything waiting (9.5): the start, the second look three minutes into play, a
## sign-in without a network, and a no that forgets. Each frame of the tree is timed whole, with nothing else in it.

const Clock := preload("res://addons/inlet/core/clock.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Store := preload("res://addons/inlet/core/store.gd")
const StoreFiles := preload("res://addons/inlet/core/store_files.gd")
const Text := preload("res://addons/inlet/core/text.gd")
const FOLDER := "user://inlet-editor/"
const ADDRESS := "http://127.0.0.1:9"
const INSTALLATION := "0193f2a4-7c1e-4abc-8def-0123456789ab"
const SESSION := "0193f2a4-7c1e-7abc-8def-0123456789ab"
const IDS := {"crash": "cdb_123456789012", "analytics": "adb_123456789012", "config": "cfg_123456789012", "feedback": "fdb_123456789012", "support": "sup_123456789012"}

var inlet: Inlet
var _sleep := OS.low_processor_usage_mode_sleep_usec
var _last := 0
var _times: PackedFloat64Array = []


func before() -> void:
	_clean()
	# Without it, a run without a window sleeps 7 ms in each frame.
	OS.low_processor_usage_mode_sleep_usec = 0


func after() -> void:
	OS.low_processor_usage_mode_sleep_usec = _sleep
	if inlet != null:
		inlet.free()
	_clean()


func _clean() -> void:
	var folder := StoreFiles.folder(OS.has_feature("editor"))
	if DirAccess.dir_exists_absolute(folder):
		for name: String in DirAccess.get_files_at(folder):
			DirAccess.remove_absolute(folder + name)


static func _ending(module: String) -> String:
	return Store.ending(ADDRESS, str(IDS[module]))


## 150 files, 900 KB: what ten runs that were killed left.
func _fill() -> void:
	var store := StoreFiles.new(StoreFiles.folder(OS.has_feature("editor")))
	var clock := Clock.new()
	var runs: PackedStringArray = []
	for number: int in 10:
		var run := Text.uuid_v7(clock.now() - (20 - number) * 60_000).replace("-", "")
		runs.append(run)
		store.write("run-" + run, {
			"touches": 1, "at": clock.now() - 60_000, "started_at": clock.now() - 100_000, "uptime_ms": 5000, "is_resting": false, "is_watched": false,
			"release": {"version": "1.0"}, "identity": {"session_id": SESSION, "installation_id": INSTALLATION, "app_version": "1.0"},
		})
	for number: int in 90:
		var id := Text.uuid_v7(clock.now()).replace("-", "")
		store.write(Store.key_of(Store.REPORT, runs[number % 10], "%06d_%s" % [number, id], _ending("crash")), {"envelope": {
			"eventId": id, "timestamp": clock.iso(), "kind": "exception", "platform": "other", "release": {"version": "1.0"}, "sdk": {"name": "inlet-godot", "version": "0.1.0"},
			"exception": {"type": "ScriptError", "message": "Number %d" % number, "handled": true, "frames": range(40).map(func(line: int) -> Dictionary:
				return {"function": "_a_function_of_the_game", "file": "res://levels/a_level_of_the_game.gd", "line": line, "inApp": true})},
			"sessionId": SESSION, "installationId": INSTALLATION,
		}})
	for number: int in 10:
		var rows: Array[Dictionary] = []
		for at: int in 100:
			rows.append({"standard": false, "event": {
				"eventId": Text.uuid_v7(clock.now()), "name": "level_done", "category": "game", "timestamp": clock.iso(), "params": {"level": at, "won": true},
				"sessionId": SESSION, "installationId": INSTALLATION, "app": {"version": "1.0"}, "platform": "macos",
			}})
		store.append(Store.key_of(Store.EVENTS, runs[number], "0001", _ending("analytics")), rows)
	for number: int in 20:
		var name := Text.uuid_v7(clock.now()).replace("-", "")
		store.write(Store.key_of("submission", runs[number % 10], name, _ending("feedback")), {
			"intent_id": "int_%012d" % number, "token": "t".repeat(40), "queued_at": clock.now(), "identity": {"sessionId": SESSION, "installationId": INSTALLATION},
			"payload": {"formVersion": 1, "answers": {"el_000000000004": {"text": "x".repeat(400)}}},
		})
		store.write(Store.key_of("message", runs[number % 10], name, _ending("support")), {
			"message_id": Text.uuid_v7(clock.now()), "owner": "", "conversation": "local-%d" % (number % 4), "at": clock.now() - 1000 + number, "device": "",
			"body": {"text": "x".repeat(400), "sessionId": SESSION, "installationId": INSTALLATION}, "pictures": [],
		})
	store.write("installation-id", {"id": INSTALLATION})


func _time() -> void:
	var now := Time.get_ticks_usec()
	_times.append((now - _last) / 1000.0)
	_last = now


## The next frames, the first with what `work` takes itself.
func _frames_of(work: Callable, count: int) -> PackedFloat64Array:
	# Heard before the SDK at each frame, or what it does in the second would be counted with the first.
	tree.process_frame.connect(_time)
	await tree.process_frame
	_times.clear()
	_last = Time.get_ticks_usec()
	work.call()
	await frames(count)
	tree.process_frame.disconnect(_time)
	return _times.duplicate()


func _within(what: String, times: PackedFloat64Array, budget_ms: float) -> void:
	var long: PackedStringArray = []
	var longest := 0.0
	for at: int in times.size():
		longest = maxf(longest, times[at])
		if times[at] > 0.5 and long.size() < 12:
			long.append("%.1f (%d)" % [times[at], at + 1])
	print("      %s: %.1f ms, of %.0f; the frames above 0.5: %s" % [what, longest, budget_ms, ", ".join(long)])
	check(longest <= budget_ms * 3.0, "%s took %.3f ms, of %.2f" % [what, longest, budget_ms])


func _start() -> void:
	for module: String in IDS:
		ProjectSettings.set_setting("inlet/%s/database_id" % module, IDS[module])
	ProjectSettings.set_setting("inlet/base_url", ADDRESS)
	ProjectSettings.set_setting("inlet/publishable_key", "ipk_x")
	ProjectSettings.set_setting("inlet/send_from_editor", true)
	inlet = Inlet.new()
	for name: String in ["base_url", "publishable_key", "send_from_editor"]:
		ProjectSettings.set_setting("inlet/" + name, null)
	for module: String in IDS:
		ProjectSettings.set_setting("inlet/%s/database_id" % module, null)
	tree.root.add_child(inlet)


func test_the_frames_of_a_game_with_everything_waiting() -> void:
	_fill()
	var times: PackedFloat64Array = await _frames_of(_start, 3)
	var whole := 0.0
	for one: float in times:
		whole += one
	_within("the start, its first three frames together", [whole], 30.0)
	times = await _frames_of(func() -> void: pass, 60)
	_within("the frames after it", times, 2.0)
	await tree.create_timer(1.0).timeout
	times = await _frames_of(func() -> void: inlet._look_again(false), 120)
	_within("the second look", times, 2.0)
	await tree.create_timer(1.0).timeout
	# Past what a frame may take, once: each of these messages is of who signs in before the call ends, or were the game killed
	# they would be of whoever comes next (SU-163).
	times = await _frames_of(func() -> void: inlet.set_user_id("alice"), 60)
	_within("the first sign-in, after twenty messages of nobody", times, 5.0)
	inlet.set_user_id(null)
	await tree.create_timer(1.0).timeout
	times = await _frames_of(func() -> void: inlet.set_user_id("alice"), 60)
	_within("a sign-in", times, 2.0)
	await tree.create_timer(1.0).timeout
	times = await _frames_of(func() -> void: inlet.analytics.set_enabled(false, true), 240)
	_within("a no that forgets", times, 2.0)
	for key: String in inlet._core.store.keys(""):
		check(not (str(inlet._core.store.read(key)) + str(inlet._core.store.rows(key))).contains(INSTALLATION), key)
