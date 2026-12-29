extends "res://tests/test_case.gd"
## FR-195, GD-100: the SDK decides an answer as the server does.

const Rules := preload("res://addons/inlet/feedback/answer_rules.gd")
const Json := preload("res://addons/inlet/core/json.gd")


func test_every_example_of_the_server_is_decided_alike() -> void:
	var cases := examples("answers")
	check(cases.size() > 100, "cases")
	for one: Dictionary in cases:
		var given: Dictionary = Json.read(Json.write(one["in"]))
		var want: Dictionary = Json.read(Json.write(one["out"]))
		var definition: Dictionary = Json.snake(Json.dictionary_of(given, "definition"))
		var answers := {}
		var asked := Json.dictionary_of(given, "answers")
		for id: String in asked:
			answers[id] = Json.snake(asked[id])
		var found := Rules.validate(definition, answers)
		var out := {"ok": found["ok"]}
		if found["ok"]:
			var stored := {}
			var made: Dictionary = found["answers"]
			for id: String in made:
				stored[id] = Json.camel(made[id])
			out["answers"] = stored
		else:
			out["codes"] = Json.list_of(found, "details").map(func(detail: Dictionary) -> String: return str(detail["code"]))
		check_equal(out, want, str(one["name"]))


func test_what_is_no_answer_is_invalid_and_not_an_error() -> void:
	var definition := {"pages": [{"elements": [
		{"id": "a", "type": "choice", "label": "A", "selection": "single", "options": [{"id": "o"}]},
		{"id": "b", "type": "text", "label": "B", "max_length": 5},
		{"id": "c", "type": "screenshot", "label": "C", "max_count": 1},
	]}]}
	for answer: Variant in [5, "o", {"option_id": 5}, {"option_ids": [5]}, {"value": 5}, {"attachment_ids": "x"}, {}]:
		check_equal(Rules.validate(definition, {"a": answer, "b": answer, "c": answer})["ok"], false, var_to_str(answer))


func test_an_address_of_any_length_is_decided_at_once() -> void:
	var definition := {"pages": [{"elements": [{"id": "e", "type": "email", "label": "E"}]}]}
	var began := Time.get_ticks_msec()
	check_equal(Rules.validate(definition, {"e": {"value": "a@" + "b.".repeat(100000)}})["ok"], false, "refused")
	check(Time.get_ticks_msec() - began < 500, "at once")


func test_the_wire_has_the_names_the_server_reads_and_keeps_the_ids() -> void:
	var wire := Rules.to_wire({"el_000000000002": {"option_id": "op_a"}, "el_3": {"option_ids": ["x"]}, "el_4": {"value": "hi"}, "el_6": {"attachment_ids": ["att_1"]}})
	check_equal(wire, {"el_000000000002": {"optionId": "op_a"}, "el_3": {"optionIds": ["x"]}, "el_4": {"value": "hi"}, "el_6": {"attachmentIds": ["att_1"]}})
