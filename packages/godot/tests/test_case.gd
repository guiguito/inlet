extends RefCounted
## What every script of tests extends. One object for each test, so that nothing is left from the one before.

var tree: SceneTree
var checks := 0
var failures: PackedStringArray = []
## What the engine may print as an error in this test.
var expected_errors: PackedStringArray = []


func before() -> void:
	pass


func after() -> void:
	pass


func check(condition: bool, message: String) -> void:
	checks += 1
	if not condition:
		failures.append(message)


func check_equal(actual: Variant, expected: Variant, message: String = "") -> void:
	checks += 1
	if typeof(actual) != typeof(expected) or actual != expected:
		failures.append("%s\n        got      %s\n        expected %s" % [message, var_to_str(actual), var_to_str(expected)])


func frames(count: int = 1) -> void:
	for _i: int in count:
		await tree.process_frame


func until(condition: Callable, seconds: float = 5.0) -> bool:
	var end := Time.get_ticks_msec() + int(seconds * 1000.0)
	while true:
		var met: bool = condition.call()
		if met:
			return true
		if Time.get_ticks_msec() > end:
			return false
		await tree.process_frame
	return false


static func examples(name: String) -> Array:
	var read: Array = JSON.parse_string(FileAccess.get_file_as_string("res://tests/examples/%s.json" % name))
	return read
