extends "res://tests/test_case.gd"


func test_the_examples_are_there() -> void:
	for name: String in ["text", "fingerprint", "patterns", "events", "answers"]:
		check(examples(name).size() > 10, name)
