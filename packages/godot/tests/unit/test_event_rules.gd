extends "res://tests/test_case.gd"
## GD-100: the rules of an event, held to those of `@inlet/shared` by tests/examples/events.json.

const EventRules := preload("res://addons/inlet/analytics/event_rules.gd")
const Json := preload("res://addons/inlet/core/json.gd")


func test_the_examples() -> void:
	for one: Dictionary in examples("events"):
		if one["name"] == "limits":
			continue
		var given: Dictionary = Json.read(Json.write(one["in"]))
		var got := EventRules.validate(given)
		check_equal(Json.read(Json.write(got)), Json.read(Json.write(one["out"])), str(one["name"]))


func test_an_event_with_what_json_has_no_word_for_is_refused_and_its_param_named() -> void:
	var event: Dictionary = Json.read(Json.write(examples("events")[0]["in"]))
	for value: Variant in [Vector2.ONE, RefCounted.new(), INF, NAN, null, [], Color.RED, NodePath("a")]:
		event["params"] = {"at": value}
		check_equal(EventRules.validate(event), {"ok": false, "code": "invalid_event", "field": "params.at"}, str(value))
	event["params"] = {&"door": &"red", "n": -3, "f": 0.5, "b": false}
	check_equal(EventRules.validate(event)["event"]["params"], {"door": "red", "n": -3, "f": 0.5, "b": false})
