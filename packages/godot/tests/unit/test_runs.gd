extends "res://tests/test_case.gd"

const FakeClock := preload("res://tests/fake_clock.gd")
const Identity := preload("res://addons/inlet/core/identity.gd")
const Runs := preload("res://addons/inlet/core/runs.gd")
const Store := preload("res://addons/inlet/core/store.gd")

var clock := FakeClock.new()
# One folder, which every run of a test shares.
var store := Store.new()


## A run of the game that has begun and looked.
func _run(found: Array[Dictionary] = []) -> Runs:
	var runs := Runs.new(clock, store, Identity.new(clock, store))
	runs.release = {"version": "1.2"}
	runs.is_watched = true
	runs.found_dead.connect(func(run: Dictionary) -> void: found.append(run))
	runs.begin()
	runs.look()
	return runs


func test_a_run_that_is_touched_is_never_found_dead_and_one_that_is_not_is_found_once() -> void:
	var lives := _run()
	var died := _run()
	clock.pass_time(90.0)
	died.touch()
	var found: Array[Dictionary] = []
	var next := _run(found)
	for _minute: int in 3:
		clock.pass_time(60.0)
		lives.touch()
	next.look_again()
	check_equal(found.size(), 1)
	check_equal(found[0]["id"], died.id())
	check_equal(found[0]["uptime_ms"], 90_000)
	check_equal(found[0]["last_seen_at"], clock.ms - 180_000)
	check_equal(found[0]["release"], {"version": "1.2"})
	check_equal(found[0]["is_watched"], true)
	check_equal(next.dead, found)
	next.look_again()
	_run(found).look_again()
	check_equal(found.filter(func(run: Dictionary) -> bool: return run["id"] == died.id()).size(), 1)


func test_a_game_started_again_at_once_finds_the_run_that_died_three_minutes_later() -> void:
	var died := _run()
	var found: Array[Dictionary] = []
	var next := _run(found)
	check_equal(found.size(), 0)
	check(not next.is_free("events-%s-1-d" % died.id()), "not free yet")
	clock.pass_time(180.0)
	next.look_again()
	check_equal(found.size(), 1)
	check(next.is_free("events-%s-1-d" % died.id()), "free")
	check(next.is_free("events-%s-1-d" % next.id()), "its own")


func test_a_run_not_touched_for_an_hour_is_found_seventy_seconds_into_the_next() -> void:
	var died := _run()
	clock.pass_time(3601.0)
	var recent := _run()
	var found: Array[Dictionary] = []
	var next := _run(found)
	check_equal(found.size(), 0)
	clock.pass_time(70.0)
	next.look_at_the_old()
	check_equal(found.size(), 1)
	check_equal(found[0]["id"], died.id())
	next.look_again()
	check_equal(found.size(), 2)
	check_equal(found[1]["id"], recent.id())


## The other game was asleep with the machine, or its clock was moved: it lives, and touches its mark within a minute.
func test_a_run_that_slept_for_an_hour_is_not_dead() -> void:
	var lives := _run()
	clock.ms += 5 * 3600 * 1000
	var found: Array[Dictionary] = []
	var next := _run(found)
	clock.pass_time(60.0)
	lives.touch()
	clock.pass_time(10.0)
	next.look_at_the_old()
	clock.pass_time(110.0)
	next.look_again()
	check_equal(found.size(), 0)
	check(not next.is_free("events-%s-1-d" % lives.id()), "its own")


func test_forgetting_takes_the_installation_out_of_every_mark_and_of_what_was_found() -> void:
	var first := Identity.new(clock, store)
	first.set_analytics_on(true)
	var installation := first.installation_id_for(&"crash")
	first.session_id(true)
	var session := first.session_id(false)
	for _i: int in 3:
		Runs.new(clock, store, first).begin()
	var identity := Identity.new(clock, store)
	var next := Runs.new(clock, store, identity)
	next.begin()
	next.look()
	# One was judged, one is not yet, and one lives.
	var keys := store.keys("run-")
	keys.remove_at(keys.find("run-" + next.id()))
	next._judge(keys[0])
	check_equal(next.dead[0]["identity"], {"session_id": session, "installation_id": installation})
	identity.forget()
	check_equal(next.dead[0]["identity"], {"session_id": session})
	for key: String in store.keys("run-"):
		check(not str(store.read(key)).contains(installation), key)
	next.look_again()
	check_equal(next.dead.size(), 3)
	check(not str(next.dead).contains(installation), "found afterwards")


func test_a_run_that_leaves_is_not_found_and_what_it_left_is_free() -> void:
	var left := _run()
	left.leave()
	left.touch()
	var found: Array[Dictionary] = []
	clock.pass_time(4000.0)
	var next := _run(found)
	next.look_again()
	check_equal(found.size(), 0)
	check(next.is_free("events-%s-1-d" % left.id()), "free")


func test_a_run_that_a_phone_put_away_is_not_found_dead() -> void:
	var away := _run()
	away.rest(true)
	var found: Array[Dictionary] = []
	clock.pass_time(4000.0)
	var next := _run(found)
	check(next.is_free("events-%s-1-d" % away.id()), "free at once")
	# One that came back and died is.
	next.rest(true)
	next.rest(false)
	clock.pass_time(4000.0)
	_run(found).look_at_the_old()
	check_equal(found.size(), 1)


func test_a_clock_set_back_or_forward_makes_no_run_dead() -> void:
	var lives := _run()
	var found: Array[Dictionary] = []
	clock.ms -= 3 * 3600 * 1000
	var next := _run(found)
	clock.pass_time(60.0)
	lives.touch()
	clock.pass_time(120.0)
	next.look_again()
	check_equal(found.size(), 0)


func test_the_mark_holds_the_identity_only_while_analytics_is_on() -> void:
	var identity := Identity.new(clock, store)
	var runs := Runs.new(clock, store, identity)
	runs.begin()
	var key := "run-" + runs.id()
	identity.session_id(true)
	check_equal(store.read(key)["identity"], {})
	identity.app_version = "2.0"
	identity.set_analytics_on(true)
	check_equal(Runs.Json.text_of(Runs.Json.dictionary_of(store.read(key), "identity"), "session_id"), identity.session_id(false))
	identity.rotate(&"reset")
	check_equal(store.read(key)["identity"], {"session_id": identity.session_id(false), "installation_id": identity.installation_id_for(&"crash"), "app_version": "2.0"})
	identity.forget()
	check_equal(store.read(key)["identity"], {})


func test_a_mark_that_cannot_be_read_is_still_a_run_that_ended() -> void:
	store.write("run-0193f2a47c1e7abc8def0123456789ab", {"touches": "x", "identity": {"session_id": "no uuid"}, "release": [], "at": -5})
	var found: Array[Dictionary] = []
	var next := _run(found)
	clock.pass_time(180.0)
	next.look_again()
	check_equal(found.size(), 1)
	check_equal(found[0]["identity"], {})
	check_equal(found[0]["uptime_ms"], -1)


## A game that dies ten seconds into each start: no run of it ever looks again.
func test_a_game_that_dies_soon_after_each_start_is_found_at_the_first_look() -> void:
	var died := _run()
	var found: Array[Dictionary] = []
	for _start: int in 2:
		clock.pass_time(100.0)
		_run(found)
	check_equal(found.size(), 0, "one run saw it unchanged for less than three minutes")
	clock.pass_time(100.0)
	_run(found)
	check_equal(found.size(), 1)
	check_equal(found[0]["id"], died.id())


func test_one_earlier_look_is_not_enough_nor_two_within_three_minutes() -> void:
	_run()
	var found: Array[Dictionary] = []
	_run(found)
	clock.pass_time(1000.0)
	_run(found)
	check_equal(found.size(), 0, "one")
	store = Store.new()
	_run()
	for _start: int in 4:
		clock.pass_time(40.0)
		_run(found)
	check_equal(found.size(), 0, "within three minutes")


func test_a_run_that_lives_is_not_found_by_what_earlier_ones_saw() -> void:
	var lives := _run()
	var found: Array[Dictionary] = []
	for _start: int in 5:
		clock.pass_time(100.0)
		lives.touch()
		_run(found)
	check_equal(found.filter(func(run: Dictionary) -> bool: return run["id"] == lives.id()).size(), 0)


## Set back a day after the first look: the time it was seen is still to come, and counts for nothing.
func test_a_clock_set_back_between_two_starts_begins_the_count_again() -> void:
	_run()
	var found: Array[Dictionary] = []
	_run(found)
	clock.ms -= 24 * 3600 * 1000
	_run(found)
	clock.pass_time(200.0)
	_run(found)
	check_equal(found.size(), 0, "seen once since")
	_run(found)
	check(found.size() >= 1, "and then found, without waiting a day")


func test_what_was_seen_holds_no_identity_and_no_run_that_is_gone() -> void:
	var identity := Identity.new(clock, store)
	identity.set_analytics_on(true)
	var installation := identity.installation_id_for(&"crash")
	var first := Runs.new(clock, store, identity)
	first.begin()
	var next := _run()
	var seen := str(store.read(Runs.SEEN))
	check(seen.contains(first.id()) and not seen.contains(installation) and not seen.contains(next.id()), seen)
	first.leave()
	next.leave()
	_run()
	check(not store.has(Runs.SEEN), str(store.read(Runs.SEEN)))
