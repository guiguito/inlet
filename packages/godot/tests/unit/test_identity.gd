extends "res://tests/test_case.gd"

const FakeClock := preload("res://tests/fake_clock.gd")
const Identity := preload("res://addons/inlet/core/identity.gd")
const Store := preload("res://addons/inlet/core/store.gd")

var clock := FakeClock.new()
var store := Store.new()
var identity := Identity.new(clock, store)
var begun: Array[StringName] = []


func before() -> void:
	identity.session_started.connect(func(trigger: StringName) -> void: begun.append(trigger))


func test_a_session_is_extended_by_activity_and_ends_without() -> void:
	check_equal(identity.peek_session_id(), "")
	var first := identity.session_id(true)
	for _i: int in 5:
		clock.pass_time(25 * 60.0)
		check_equal(identity.session_id(true), first)
	clock.pass_time(20 * 60.0)
	check_equal(identity.session_id(false), first)
	clock.pass_time(11 * 60.0)
	check_equal(identity.peek_session_id(), "")
	check(identity.session_id(true) != first, "another")
	check_equal(begun, [&"launch", &"resume"] as Array[StringName])


func test_a_session_ends_after_a_day() -> void:
	var first := identity.session_id(true)
	for _i: int in 24 * 3 + 1:
		clock.pass_time(20 * 60.0)
		identity.session_id(true)
	check(identity.session_id(true) != first, "another")


func test_a_clock_set_back_neither_ends_a_session_nor_keeps_it() -> void:
	var first := identity.session_id(true)
	clock.ms -= 3600 * 1000
	check_equal(identity.session_id(false), first)
	clock.pass_time(31 * 60.0)
	check(identity.session_id(true) != first, "another")
	# A phone that slept: the engine's clock stood still.
	var second := identity.session_id(true)
	clock.ms += 31 * 60 * 1000
	check(identity.session_id(true) != second, "another")


func test_the_user() -> void:
	var told: PackedStringArray = []
	identity.user_changed.connect(func(id: String) -> void: told.append(id))
	identity.set_user_id("u1")
	identity.set_user_id("u1")
	identity.set_user_id(42)
	check_equal(identity.current_user_id(), "42")
	identity.set_user_id(null)
	identity.set_user_id("")
	check_equal(told, PackedStringArray(["u1", "42", ""]))
	identity.set_user_id("😀".repeat(100))
	check_equal(identity.current_user_id(), "😀".repeat(64))


func test_no_installation_id_is_attached_to_a_crash_while_analytics_is_off() -> void:
	for module: StringName in [&"crash", &"feedback", &"support", &"analytics"]:
		check_equal(identity.installation_id_for(module), "")
	check_equal(store.keys(""), PackedStringArray())
	var made := identity.installation_id_for(&"config")
	check(made != "", "config makes one")
	check_equal(identity.installation_id_for(&"crash"), "")
	identity.set_analytics_on(true)
	check_equal(identity.installation_id_for(&"crash"), made)
	check_equal(Identity.new(clock, store).installation_id_for(&"config"), made)
	identity.set_analytics_on(false)
	check_equal(identity.installation_id_for(&"crash"), "")


func test_an_installation_id_that_is_none_is_replaced() -> void:
	store.write(Identity.INSTALLATION, {"id": "<script>"})
	check_equal(identity.installation_id_for(&"config").length(), 36)
	check_equal(store.read(Identity.INSTALLATION)["id"], identity.installation_id_for(&"config"))


func test_forgetting_leaves_nothing_and_tells_the_modules() -> void:
	identity.set_analytics_on(true)
	var before_it := identity.installation_id_for(&"analytics")
	var session := identity.session_id(true)
	identity.flag_crash({"session_id": session, "at": 5})
	store.write(Identity.STATE, {"attribution": "x"})
	store.write(Identity.OPT_OUT, {"opted_out": true})
	var told: Array[bool] = [false]
	identity.forgotten.connect(func() -> void: told[0] = true)
	identity.forget()
	check(told[0], "told")
	check_equal(store.keys(""), PackedStringArray([Identity.OPT_OUT]))
	check_equal(identity.peek_session_id(), "")
	identity.set_analytics_on(true)
	check(identity.installation_id_for(&"analytics") != before_it, "another")


func test_the_config_module_may_take_its_id_away_unless_analytics_has_it() -> void:
	var made := identity.installation_id_for(&"config")
	identity.set_analytics_on(true)
	identity.drop_installation_id()
	check_equal(store.read(Identity.INSTALLATION), {"id": made})
	identity.set_analytics_on(false)
	identity.drop_installation_id()
	check_equal(store.keys(""), PackedStringArray())


func test_a_crash_of_an_earlier_run_waits_for_a_yes() -> void:
	var flags: Array[Dictionary] = []
	identity.crash_flagged.connect(func(flag: Dictionary) -> void: flags.append(flag))
	identity.flag_crash({"session_id": "s1", "at": 1})
	identity.flag_crash({"session_id": "s2", "at": 2}, true)
	check_equal(flags.size(), 0)
	check_equal(store.keys(""), PackedStringArray())
	identity.set_analytics_on(true)
	check_equal(flags, [{"session_id": "s2", "at": 2}] as Array[Dictionary])
	check_equal(identity.pending_flags(), flags)
	identity.settle_flag(flags[0])
	check_equal(identity.pending_flags(), [] as Array[Dictionary])
	check(not store.has(Identity.FLAGS), "removed")


func test_where_nothing_lasts_the_identity_is_ephemeral() -> void:
	identity.set_analytics_on(true)
	check(identity.is_ephemeral(), "a store in memory")
