extends "res://tests/test_case.gd"
## What the core does for the hooks of every module, and for who listens to errors (GD-013, GD-045).

const Core := preload("res://addons/inlet/core/core.gd")
const Quiet := preload("res://addons/inlet/core/quiet.gd")
const Runs := preload("res://addons/inlet/core/runs.gd")

var core: Core
var node := Node.new()


func before() -> void:
	core = Core.new(node, Core.Store.new())


func after() -> void:
	node.free()


func test_a_hook_gives_its_answer_and_one_that_broke_gives_nothing() -> void:
	expected_errors = ["Error calling method from 'callv'"]
	check_equal(core.ask(func(value: int) -> int: return value + 1, 1), 2)
	check_equal(core.ask(Callable(), 1), null)
	var gone := Node.new()
	var hook := gone.set_name
	gone.free()
	check_equal(core.ask(hook, "a"), null)
	# The engine gives the empty value of what it says it returns.
	check_equal(core.ask(func() -> int: return 1, 1), 0, "it takes no argument")
	check_equal(core.ask(func(_value: int) -> int:
		await tree.process_frame
		return 1, 1), null, "it waits")
	check_equal(core.ask(func(value: int) -> int:
		check(Quiet.hears(false), "an error within is let alone")
		# As the logger does when a script fails.
		Quiet.hears(true)
		return value, 1), null, "a script failed in it")
	check(not Quiet.hears(false), "the thread is quiet for ever")


func test_a_null_that_was_meant_is_told_from_a_hook_that_broke() -> void:
	expected_errors = ["Nonexistent function 'nothing_like_it'"]
	check_equal(core.answer_of(func(_value: int) -> Variant: return null, 1), {"given": null})
	check_equal(core.answer_of(func(_value: int) -> Variant:
		var nobody: Variant = null
		@warning_ignore("unsafe_method_access")
		nobody.nothing_like_it()
		return 1, 1), {}, "a script failed in it")
	check_equal(core.answer_of(func() -> Variant: return 1, 1), {}, "it takes no argument")


func test_a_hook_within_a_hook_hides_no_failure_and_takes_none() -> void:
	check_equal(core.answer_of(func(value: int) -> int:
		Quiet.hears(true)
		core.ask(func(inner: int) -> int: return inner, 1)
		return value, 1), {}, "the outer one broke before")
	check_equal(core.answer_of(func(value: int) -> int:
		check_equal(core.answer_of(func(inner: int) -> int:
			Quiet.hears(true)
			return inner, 1), {}, "the inner one broke")
		return value, 1), {"given": 1}, "the outer one did not")


func test_a_quiet_thread_is_not_another() -> void:
	Quiet.begin()
	Quiet.begin()
	Quiet.end()
	var thread := Thread.new()
	thread.start(func() -> bool: return Quiet.hears(false))
	check_equal(thread.wait_to_finish(), false)
	check(Quiet.hears(false), "one end for two beginnings")
	Quiet.end()
	check(not Quiet.hears(false), "ended")


func test_a_mark_says_who_would_hear_of_the_end() -> void:
	core.runs.watched_for = "0123456789abcdef"
	core.runs.begin()
	var next := Runs.new(core.clock, core.store, core.identity)
	next.look()
	next.look_again()
	check_equal(next.dead[0]["watched_for"], "0123456789abcdef")
