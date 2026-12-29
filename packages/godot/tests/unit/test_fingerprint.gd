extends "res://tests/test_case.gd"

const Fingerprint := preload("res://addons/inlet/crash/fingerprint.gd")


func test_the_examples_that_inlet_sdk_wrote() -> void:
	for example: Dictionary in examples("fingerprint"):
		var name: String = example["name"]
		if name.begins_with("message: "):
			var message: String = example["in"]
			check_equal(Fingerprint.normalize(message), example["out"], name)
		elif name.begins_with("fingerprint: "):
			var envelope: Dictionary = example["in"]
			var expected: Dictionary = example["out"]
			check_equal(Array(Fingerprint.parts(envelope)), expected["parts"], name)
			check_equal(Fingerprint.of(envelope), expected["hash"], name)
