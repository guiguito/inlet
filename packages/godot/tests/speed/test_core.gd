extends "res://tests/test_case.gd"
## The budgets of 9.5 that the core has. Printed, and failed at three times each: this machine is not the phone they are for.

const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Probe := preload("res://tests/probe_module.gd")
const StoreFiles := preload("res://addons/inlet/core/store_files.gd")
const FOLDER := "user://inlet-editor/"


func after() -> void:
	for name: String in ["base_url", "publishable_key", "crash/database_id"]:
		ProjectSettings.set_setting("inlet/" + name, null)
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


func _within(what: String, ms: float, budget_ms: float) -> void:
	print("      %s: %.3f ms, of %.2f" % [what, ms, budget_ms])
	check(ms <= budget_ms * 3.0, "%s took %.3f ms, of %.2f" % [what, ms, budget_ms])


static func _ms(since: int) -> float:
	return (Time.get_ticks_usec() - since) / 1000.0


func _start() -> Inlet:
	ProjectSettings.set_setting("inlet/base_url", "http://127.0.0.1:9")
	ProjectSettings.set_setting("inlet/publishable_key", "ipk_x")
	ProjectSettings.set_setting("inlet/crash/database_id", "cdb_123456789012")
	var inlet := Inlet.new()
	inlet._modules.append(Probe.new(inlet._core, &"crash"))
	inlet._start_those_with_a_database()
	return inlet


func test_a_start_with_a_megabyte_waiting() -> void:
	var store := StoreFiles.new(FOLDER)
	for file: int in 20:
		var rows: Array[Dictionary] = []
		for number: int in 100:
			rows.append({"name": "level_finished", "params": {"level": number, "text": "x".repeat(450)}})
		store.append("events-%032d-%d-d" % [file, file], rows)
	var before_it := Time.get_ticks_usec()
	var inlet := _start()
	tree.root.add_child(inlet)
	inlet._first_frame()
	# The module that sends them reads one segment in a frame.
	var segment := inlet._core.store.rows(inlet._core.store.keys("events-")[0])
	_within("start, with 1 MB waiting", _ms(before_it), 30.0)
	check_equal(segment.size(), 100)
	before_it = Time.get_ticks_usec()
	inlet._core.store.rows(inlet._core.store.keys("events-")[1])
	_within("a segment of a hundred, read", _ms(before_it), 2.0)
	inlet.free()


func test_an_idle_second() -> void:
	var inlet := _start()
	tree.root.add_child(inlet)
	await frames(5)
	# Nothing of the addon is called at a frame: no script to time, and nothing allocated.
	check(not inlet.is_processing() and not inlet.is_physics_processing(), "it processes")
	var objects := Performance.get_monitor(Performance.OBJECT_COUNT)
	var began := Time.get_ticks_msec()
	while Time.get_ticks_msec() - began < 1000:
		await tree.process_frame
	check(Performance.get_monitor(Performance.OBJECT_COUNT) <= objects, "it allocates")
	inlet.free()


func test_what_is_done_often() -> void:
	var store := StoreFiles.new(FOLDER)
	var event := {"eventId": "0193f2a4-7c1e-7abc-8def-0123456789ab", "name": "level_finished", "timestamp": "2026-12-29T10:00:00.000Z", "params": {"level": 3, "time": 41.5, "won": true}, "sessionId": "0193f2a4-7c1e-7abc-8def-0123456789ab", "app": {"version": "1.0.0"}, "platform": "macos", "os": {"name": "macOS", "version": "15.1"}, "sdk": {"name": "inlet-godot", "version": "0.1.0"}}
	var fifty: Array[Dictionary] = []
	for _i: int in 50:
		fifty.append(event)
	_within("one event written as JSON", _best(func() -> void: Json.write(event)), 0.2)
	_within("fifty events added to a file", _best(func() -> void: store.append("events-a-1-d", fifty)), 2.0)
	_within("a mark touched", _best(func() -> void: store.write("run-a", {"touches": 1, "release": {"version": "1"}})), 2.0)
	for number: int in 200:
		store.write("report-a-%d-d" % number, event)
	_within("the first write, which counts what two hundred files hold", _best(func() -> void: StoreFiles.new(FOLDER).write("x", {})), 10.0)
	var answer := {"values": range(20_000).map(func(number: int) -> String: return "a value of the config %d" % number)}
	_within("a value of 600 KB handed to a thread", _best(func() -> void: store.write_large("config-d", answer)), 2.0)
	store.finish()
	_within("the next", _best(func() -> void: store.write("x", {})), 2.0)


## Of ten times, the shortest: what the work takes, and not what else this machine did.
func _best(work: Callable) -> float:
	var best := INF
	for _i: int in 10:
		var begin := Time.get_ticks_usec()
		work.call()
		best = minf(best, _ms(begin))
	return best
