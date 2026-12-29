extends "res://tests/test_case.gd"

const FakeClock := preload("res://tests/fake_clock.gd")
const Pacer := preload("res://addons/inlet/core/pacer.gd")

var clock := FakeClock.new()
var pacer := Pacer.new(clock)


func test_waits_grow_up_to_five_minutes_and_an_answer_ends_them() -> void:
	check(pacer.is_open(), "open")
	for most: float in [1.0, 2.0, 4.0, 8.0]:
		pacer.failed()
		check(not pacer.is_open(), "closed")
		check(pacer.seconds_left() >= most / 2.0 and pacer.seconds_left() <= most, "%s of %s" % [pacer.seconds_left(), most])
	for _i: int in 5000:
		pacer.failed()
	check(pacer.seconds_left() >= 150.0 and pacer.seconds_left() <= 300.0, str(pacer.seconds_left()))
	pacer.answered()
	check(pacer.is_open(), "open")
	pacer.failed()
	check(pacer.seconds_left() <= 1.0, "from the beginning")


func test_a_pause_lasts_what_the_server_says() -> void:
	pacer.paused(30.0)
	clock.pass_time(29.9)
	check(not pacer.is_open(), "closed")
	clock.pass_time(3.2)
	check(pacer.is_open(), "open")
	pacer.paused(0.0)
	check(pacer.seconds_left() >= 60.0, "a minute when it does not say")


func test_a_clock_set_back_an_hour_holds_no_wait() -> void:
	pacer.paused(30.0)
	clock.ms -= 3600 * 1000
	clock.seconds += 33.1
	check(pacer.is_open(), "open")
