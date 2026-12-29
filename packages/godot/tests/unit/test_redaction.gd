extends "res://tests/test_case.gd"
## GD-044, CR-094, CR-113, CR-117.

const Mistakes := preload("res://tests/mistakes.gd")


class Ears:
	extends Logger
	var said: PackedStringArray = []

	func _log_error(_function: String, _file: String, _line: int, code: String, rationale: String, _editor: bool, type: int, _traces: Array[ScriptBacktrace]) -> void:
		if type != ERROR_TYPE_WARNING:
			said.append(rationale if rationale != "" else code)


func test_the_shapes_of_the_engine() -> void:
	for example: Dictionary in examples("godot-shapes"):
		var said: String = example["in"]
		check_equal(InletRedaction.by_shape(said), example["out"], str(example["name"]))


func test_the_patterns_as_inlet_sdk_has_them() -> void:
	for example: Dictionary in examples("patterns"):
		var said: String = example["in"]
		check_equal(InletRedaction.by_pattern(said), example["out"], str(example["name"]))


## What this version says today: nothing that a player typed or a node is named after stays, and most of it can be read.
func test_what_the_engine_says_of_real_mistakes() -> void:
	expected_errors = ["(", "failed"]
	var ears := Ears.new()
	OS.add_logger(ears)
	var game := Mistakes.new()
	game.name = Mistakes.WORD
	tree.root.add_child(game)
	var all := game.script_mistakes()
	all.merge(game.engine_mistakes())
	for name: String in all:
		ears.said = []
		all[name].call()
		for said: String in ears.said:
			var left := InletRedaction.by_shape(said)
			for personal: String in ["Zoé", "zoé", "@", "alice", "lice/", "+33", "6123", "user://"]:
				check(not left.contains(personal), "%s: %s" % [name, left])
			check(left != InletRedaction.REDACTED or said.contains("parenthesis"), "%s is not known: %s" % [name, said])
	OS.remove_logger(ears)
	game.free()


func test_except_and_keep() -> void:
	var only := InletRedaction.except([RegEx.create_from_string("\\ACould not open level \\d+\\z")])
	check_equal(only.call(" Could not open level 3 "), "Could not open level 3")
	check_equal(only.call("Could not open level of Zoé"), "<redacted>")
	check_equal(only.call("ALICE: no"), "<redacted>")
	check_equal(only.call(""), "")
	check_equal(InletRedaction.keep(" Zoé "), " Zoé ")


func test_a_long_message_takes_a_time_that_grows_with_its_length() -> void:
	for unit: String in ["Can't add child 'a' to '", "a", "a.", "/a", "Invalid type in function 'a' in base '"]:
		var times: Array[int] = []
		for count: int in [2_000, 20_000]:
			var said := "Can't add child '" + unit.repeat(count) + "'"
			var began := Time.get_ticks_usec()
			InletRedaction.by_shape(said)
			times.append(Time.get_ticks_usec() - began)
		check(times[1] < times[0] * 40 + 20_000, "%s: %s" % [unit, times])
