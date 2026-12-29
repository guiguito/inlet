extends "res://tests/test_case.gd"
## What the console tells a developer, once each (GD-005, GD-014).

const Console := preload("res://tests/console.gd")
const Core := preload("res://addons/inlet/core/core.gd")

var console := Console.new()
var node := Node.new()
var core: Core


func before() -> void:
	OS.add_logger(console)
	core = Core.new(node, Core.Store.new())


func after() -> void:
	OS.remove_logger(console)
	node.free()


func _told() -> String:
	return "\n".join(console.warnings)


class Scene:
	extends Node

	func hook(value: Variant) -> Variant:
		return value


func test_a_hook_of_a_node_that_was_freed_is_named_once() -> void:
	var scene := Scene.new()
	var hook := scene.hook
	var bound := scene.hook.bind(1)
	var of_a_lambda: Callable = func(value: Variant) -> Variant: return value
	check(not core.is_gone(hook, "crash before_send") and not core.is_gone(bound, "x") and not core.is_gone(of_a_lambda, "x"), "all are there")
	check(not core.is_gone(Callable(), "crash before_send"), "none was set")
	check_equal(console.warnings.size(), 0)
	scene.free()
	check(core.is_gone(hook, "crash before_send") and core.is_gone(hook, "crash before_send"), "gone")
	check_equal(console.warnings, PackedStringArray(["Inlet: crash before_send belongs to a node that was freed. Nothing leaves until you set it again. Put it in an autoload."]))
	check(core.is_gone(bound, "support get_user_token", "Messages wait"), "gone, with what was bound to it")
	check(_told().contains("support get_user_token belongs to a node that was freed. Messages wait until you set it again."), _told())


func test_a_hook_that_names_no_method_is_not_said_to_be_freed() -> void:
	var scene := Scene.new()
	check(core.is_gone(Callable(scene, &"nothing"), "crash before_send"), "it can never be called")
	check(_told().contains("crash before_send names no method") and not _told().contains("freed"), _told())
	scene.free()


func test_an_option_that_does_not_exist_is_named_with_those_that_do() -> void:
	const KNOWN: PackedStringArray = ["params", "category"]
	core.know(&"analytics.track", {"params": {}, "category": "x"}, KNOWN)
	core.know(&"analytics.track", {}, KNOWN)
	check_equal(console.warnings.size(), 0)
	for _i: int in 3:
		core.know(&"analytics.track", {"level": 3, "params": {}, &"won": true}, KNOWN)
	check_equal(console.warnings, PackedStringArray(["Inlet: analytics.track has no option level, won. It has params, category."]))
	core.know(&"analytics.track", {"x".repeat(5000): 1}, KNOWN)
	check(console.warnings[1].length() < 200, "a long one is cut")


func test_what_names_something_else_each_time_ends() -> void:
	for number: int in 1000:
		core.know(&"analytics.track", {"level_%d" % number: 1}, ["params"])
	check(console.warnings.size() <= 100, "%d lines" % console.warnings.size())
