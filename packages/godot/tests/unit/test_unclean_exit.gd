extends "res://tests/crash_case.gd"
## A run that ended without leaving (GD-046, GD-047, CR-119).

const Runs := preload("res://addons/inlet/core/runs.gd")
const SESSION := "0193f2a4-7c1e-7abc-8def-0123456789ab"


## The mark of a run that was killed two hours ago, after five seconds.
func _leave_a_mark(change: Dictionary = {}) -> String:
	var run := "0193f2a47c1e7abc8def%012x" % randi()
	var now := int(Time.get_unix_time_from_system() * 1000.0)
	Inlet.Core.StoreFiles.new(FOLDER).write("run-" + run, {
		"touches": 1, "at": now - 7_200_000, "started_at": now - 7_205_000, "uptime_ms": 5000, "is_resting": false, "is_watched": true,
		"release": {"version": "0.9", "channel": "beta"}, "identity": {"session_id": SESSION, "app_version": "0.9"},
	}.merged(change, true))
	return run


## The game starts, and seventy seconds pass.
func _start_and_wait(options: Dictionary = {}) -> void:
	await start(options)
	inlet._core.runs.look_at_the_old()


func test_a_run_found_dead_is_one_unclean_exit_in_the_version_that_ran() -> void:
	var run := _leave_a_mark()
	await _start_and_wait()
	var report := (await reports(1))[0]
	check_equal(report["kind"], "unclean-exit")
	check_equal(report["eventId"], run)
	check_equal(report["release"], {"version": "0.9", "channel": "beta"})
	check_equal(report["exit"], {"reason": "unclean-exit", "lastUptimeMs": 5000})
	check_equal(report["sessionId"], SESSION)
	# AN-151: its session, once the game said that it may.
	var identity := inlet._core.identity
	identity.set_analytics_on(true)
	var flags := identity.pending_flags()
	check_equal(flags.size(), 1)
	check_equal(flags[0]["session_id"], SESSION)
	check_equal(flags[0]["app_version"], "0.9")
	inlet.free()
	await _start_and_wait()
	await reports(1, 0.2)


func test_one_that_was_not_watched_and_one_put_away_by_a_phone_are_no_crash() -> void:
	_leave_a_mark({"is_watched": false})
	_leave_a_mark({"is_resting": true})
	await _start_and_wait()
	await reports(0, 0.2)
	inlet.free()
	_leave_a_mark()
	await _start_and_wait({"unclean_exit": false})
	await reports(0, 0.2)
	check(not crash.is_watching(), "it watches")


func test_the_end_of_a_build_with_another_database_waits_for_that_one() -> void:
	_leave_a_mark({"watched_for": "0123456789abcdef"})
	await _start_and_wait()
	await reports(0, 0.2)
	var keys := inlet._core.store.keys("report-")
	check_equal(keys.size(), 1)
	check(keys[0].ends_with("-0123456789abcdef"), keys[0])


func test_a_run_that_leaves_and_one_that_is_open_are_not_reported() -> void:
	await _start_and_wait()
	check(crash.is_watching(), "it does not watch")
	var first := inlet
	await _start_and_wait()
	await reports(0, 0.2)
	inlet.free()
	first.free()
	await _start_and_wait()
	await reports(0, 0.2)
	check_equal(inlet._core.store.keys("run-").size(), 1)


func test_the_web_the_editor_and_a_dedicated_server_report_no_unclean_exit() -> void:
	for feature: String in ["web", "editor", "dedicated_server"]:
		check(not InletCrash.can_watch(func(asked: String) -> bool: return asked == feature), feature)
	check(InletCrash.can_watch(func(_asked: String) -> bool: return false), "a desktop build")
