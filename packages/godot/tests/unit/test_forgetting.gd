extends "res://tests/test_case.gd"
## A no that forgets (AN-225, GD-024): it holds from the call on, also for a game that is killed at any moment after it, and the
## files are done a few in each frame (9.5).

const FakeClock := preload("res://tests/fake_clock.gd")
const Identity := preload("res://addons/inlet/core/identity.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Runs := preload("res://addons/inlet/core/runs.gd")
const Store := preload("res://addons/inlet/core/store.gd")
const StoreFiles := preload("res://addons/inlet/core/store_files.gd")
const FOLDER := "user://test-forgetting/"
const DEAD := "0193f2a47c1e7abc8def0123456789ab"

var clock := FakeClock.new()
var store: StoreFiles
var identity: Identity
var runs: Runs


func before() -> void:
	after()


func after() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)
		DirAccess.remove_absolute(FOLDER)


## A run of the game. The one before is left as a killed one would.
func _run() -> void:
	store = StoreFiles.new(FOLDER)
	identity = Identity.new(clock, store)
	runs = Runs.new(clock, store, identity)
	store.go_on_forgetting()
	runs.begin()


func _key(kind: String, number: int, run: String = DEAD) -> String:
	return Store.key_of(kind, run, "%04d" % number, "d")


## What five modules keep, of a run that is dead.
func _fill(id: String) -> void:
	for number: int in 10:
		store.write(_key("report", number), {"envelope": {"message": "m%d" % number, "installationId": id, "context": {"installationId": "the game's own"}}})
		# Twice, so that there is a copy of before.
		for _i: int in 2:
			store.write(_key("submission", number), {"payload": {"n": number}, "identity": {"sessionId": "s", "installationId": id}})
		store.write(_key("message", number), {"owner": "", "body": {"text": "t", "installationId": id}})
		store.append(_key("events", number), [{"event": {"installationId": id}}])
	store.write("run-" + DEAD, {"touches": 3, "identity": {"session_id": "s", "installation_id": id}})
	store.write(Identity.STATE, {"installed": id})


func _files_with(id: String) -> PackedStringArray:
	var found: PackedStringArray = []
	for name: String in DirAccess.get_files_at(FOLDER):
		if FileAccess.get_file_as_string(FOLDER + name).contains(id):
			found.append(name)
	return found


func _reads_nothing_of(id: String, from: Store) -> void:
	for key: String in from.keys(""):
		check(not str(from.read(key)).contains(id) and not str(from.rows(key)).contains(id), key)
	check_equal(from.keys("events-").size(), 0)
	check_equal(from.read(_key("report", 3)), {"envelope": {"message": "m3", "context": {"installationId": "the game's own"}}})
	check_equal(from.read("run-" + DEAD), {"touches": 3, "identity": {"session_id": "s"}})


func _forget() -> String:
	_run()
	identity.set_analytics_on(true)
	var id := identity.installation_id_for(&"crash")
	_fill(id)
	identity.forget()
	return id


func test_it_holds_from_the_call_on_and_the_files_follow() -> void:
	var id := _forget()
	check(_files_with(id).size() > 30, "it is not all done in the call")
	_reads_nothing_of(id, store)
	var turns := 0
	while store.go_on(200.0):
		turns += 1
	check(turns > 5, "in %d turns" % turns)
	check_equal(_files_with(id), PackedStringArray())
	check(not store.has(Store.FORGETTING), "done")
	_reads_nothing_of(id, store)
	check_equal(StoreFiles.new(FOLDER).keys("submission-").size(), 10)


func test_a_game_killed_at_any_file_goes_on_at_its_next_start() -> void:
	for turns: int in [0, 1, 2, 9, 25]:
		before()
		var id := _forget()
		for _i: int in turns:
			store.go_on(0.0)
		check(_files_with(id).size() > 0, "all was done before it was killed")
		_run()
		_reads_nothing_of(id, store)
		store.finish()
		check_equal(_files_with(id), PackedStringArray(), "killed after %d" % turns)
		check(not store.has(Store.FORGETTING), "done")
		check(not store.has(Identity.INSTALLATION), "no installation")


func test_a_yes_right_after_loses_nothing_of_the_new_installation() -> void:
	for turns: int in [0, 3]:
		before()
		var id := _forget()
		for _i: int in turns:
			store.go_on(0.0)
		identity.set_analytics_on(true)
		var next := identity.installation_id_for(&"crash")
		check(next not in ["", id], "another")
		store.append(_key("events", 1, runs.id()), [{"event": {"installationId": next}}])
		store.write(_key("report", 1, runs.id()), {"envelope": {"installationId": next}})
		runs.touch()
		store.go_on(0.0)
		# Killed here, and once more at the next start.
		_run()
		store.go_on(0.0)
		_run()
		store.finish()
		check_equal(_files_with(id), PackedStringArray())
		check_equal(store.read(Identity.INSTALLATION), {"id": next})
		check_equal(store.rows(store.keys("events-")[0]), [{"event": {"installationId": next}}] as Array[Dictionary])
		check_equal(store.read(store.keys("report-")[-1]), {"envelope": {"installationId": next}})


func test_before_the_first_frame_too() -> void:
	_run()
	identity.set_analytics_on(true)
	var id := identity.installation_id_for(&"crash")
	_fill(id)
	_run()
	store.is_held = true
	store.write(_key("report", 50, runs.id()), {"envelope": {"installationId": id}})
	identity.forget()
	# Killed before that frame.
	var next := StoreFiles.new(FOLDER)
	next.go_on_forgetting()
	_reads_nothing_of(id, next)
	store.is_held = false
	store.finish()
	check_equal(_files_with(id), PackedStringArray())
	check(store.has(_key("report", 50, runs.id())), "what waited is written, without it")


func test_a_new_id_of_another_window_leaves_the_events_there() -> void:
	_run()
	identity.set_analytics_on(true)
	var id := identity.installation_id_for(&"crash")
	_fill(id)
	StoreFiles.new(FOLDER).write(Identity.INSTALLATION, {"id": "0193f2a4-7c1e-4abc-8def-0123456789ab"})
	identity.follow_the_device()
	store.finish()
	check_equal(store.keys("events-").size(), 10)
	check_equal(store.read(Identity.INSTALLATION), {"id": "0193f2a4-7c1e-4abc-8def-0123456789ab"})
	check(not str(store.read(_key("report", 3))).contains(id), "a report has it")


func test_what_a_stranger_wrote_of_it_removes_nothing_else() -> void:
	_run()
	store.write("analytics-opt-out", {"opted_out": true})
	store.write("config-d", {"active": {}})
	store.write(_key("report", 1), {"envelope": {"message": "m"}})
	var outside := FileAccess.open("user://outside.a.json", FileAccess.WRITE)
	outside.store_string("kept")
	outside.close()
	store.write(Store.FORGETTING, {"keys": ["../outside", "analytics-opt-out", "config-d", _key("report", 1), 5, {}]})
	_run()
	store.finish()
	check_equal([store.has("analytics-opt-out"), store.has("config-d"), store.has(_key("report", 1)), store.has(Store.FORGETTING)], [true, true, true, false])
	check(FileAccess.file_exists("user://outside.a.json"), "outside the folder")
	DirAccess.remove_absolute("user://outside.a.json")


func test_what_waits_to_be_sent_is_on_the_device_at_once_and_its_copy_goes_in_a_later_frame() -> void:
	_run()
	var key := _key("message", 1)
	store.write(key, {"owner": "", "text": "first"})
	store.write(key, {"owner": "a"}, true)
	check_equal(StoreFiles.new(FOLDER).read(key), {"owner": "a"})
	check(_files_with("first").size() == 1, "the copy is still there")
	store.finish()
	check_equal(_files_with("first"), PackedStringArray())
	# Written again before that, or removed.
	store.write(key, {"owner": "b"}, true)
	store.write(key, {"owner": "c"})
	store.finish()
	check_equal(StoreFiles.new(FOLDER).read(key), {"owner": "c"})
	store.write(key, {"owner": "d"}, true)
	store.remove(key)
	store.finish()
	check(not StoreFiles.new(FOLDER).has(key), "it came back")
