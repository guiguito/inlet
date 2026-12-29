extends "res://tests/test_case.gd"

const Json := preload("res://addons/inlet/core/json.gd")


func test_numbers_are_written_as_javascript_reads_them() -> void:
	for pair: Array in [[3.0, "3"], [-0.0, "0"], [3, "3"], [0.1, "0.1"], [1.0 / 3.0, "0.3333333333333333"], [5.5, "5.5"], [NAN, "null"], [INF, "null"], [9007199254740993, "9007199254740993"], [1e-7, "1e-07"], [123456789012345680.0, "123456789012345680"]]:
		check_equal(Json.write(pair[0]), pair[1], str(pair[0]))
	for number: float in [1e21, 1.5e300, 2.0 / 3.0, 1e-20, 0.1 + 0.2]:
		check_equal(JSON.parse_string(Json.write(number)), number)


func test_every_character_comes_back() -> void:
	var text := "é中😀 \" \\ / \\n \\u0041"
	for code: int in range(1, 160):
		text += String.chr(code)
	var written := Json.write({text: [text]})
	for code: int in range(1, 32):
		check(not written.contains(String.chr(code)), "a control character is left: %d" % code)
	check_equal(Json.read(written), {text: [text]})
	check(written.contains("\\u000b"), "a vertical tab as JSON has it")


func test_what_is_written_and_read() -> void:
	var value := {"a": [1, 2.5, true, null, {}, []], "b": {"c": "d"}}
	check_equal(Json.write(value), '{"a":[1,2.5,true,null,{},[]],"b":{"c":"d"}}')
	check_equal(Json.read(Json.write(value)), value)
	check_equal(Json.write({&"name": &"value", 1: PackedStringArray(["x"])}), '{"name":"value","1":["x"]}')


func test_a_whole_number_is_read_as_one() -> void:
	check_equal(Json.read('[1,1.5,-0,9007199254740992,1e300,{"a":3.0}]'), [1, 1.5, 0, 9007199254740992, 1e300, {"a": 3}])
	check_equal(Json.read("5"), 5)


func test_what_is_no_json_is_null_and_no_error() -> void:
	for text: String in ["", "{", "[1", "nul", '{"a":}', "[gd_scene]", '"\\ud800"', "1 2"]:
		check_equal(Json.read(text), null, text)


func test_what_nests_too_deep_ends() -> void:
	var list: Array = []
	list.append(list)
	check_equal(Json.write(list), "")
	list.clear()
	check_equal(Json.read("[".repeat(500) + "]".repeat(500)), null)
	check_equal(Json.read("[".repeat(100_000)), null)
	check_equal(Json.write(Json.read("[".repeat(64) + "]".repeat(64))), "[".repeat(64) + "]".repeat(64))


func test_the_spelling_of_keys() -> void:
	var sent := {"optionId": "op_1", "maxCount": 2, "nested": [{"isNewGroup": true}], "params": {"levelName": "x"}}
	var given := {"option_id": "op_1", "max_count": 2, "nested": [{"is_new_group": true}], "params": {"levelName": "x"}}
	check_equal(Json.snake(sent, ["params"]), given)
	check_equal(Json.camel(given, ["params"]), sent)
	check_equal(sent["params"], {"levelName": "x"})
