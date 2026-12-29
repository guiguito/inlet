extends "res://tests/test_case.gd"

const Json := preload("res://addons/inlet/core/json.gd")
const Text := preload("res://addons/inlet/core/text.gd")


func test_the_examples_of_the_shared_code() -> void:
	for one: Dictionary in examples("text"):
		var name: String = one["name"]
		var given: Variant = one["in"]
		var out: Variant
		if name.begins_with("truncate"):
			var pair: Array = given
			var text: String = pair[0]
			var most: float = pair[1]
			out = Text.truncate(text, int(most))
		else:
			var text: String = given
			match name.get_slice(":", 0):
				"uuid":
					out = Text.normalize_uuid(text)
				"placeholder":
					out = Text.is_placeholder_user_id(text)
				"sha256":
					out = Text.sha256_hex(text)
				"number":
					out = Json.write(text.to_float())
				_:
					check(false, "no function for " + name)
		check_equal(out, one["out"], name)


func test_lengths_are_counted_in_units_of_utf16() -> void:
	check_equal(Text.utf16_length("é😀中"), 4)
	check_equal(Text.truncate("😀😀", 3), "😀")
	check_equal(Text.truncate("😀", 1), "")
	check_equal(Text.truncate("a", -1), "")


func test_random_ids() -> void:
	var seven := Text.uuid_v7(0x0193F2A47C1E)
	check(seven.begins_with("0193f2a4-7c1e-7"), seven)
	var form := RegEx.create_from_string("\\A[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\z")
	var seen := {}
	for _i: int in 200:
		for id: String in [Text.uuid_v7(5), Text.uuid_v4()]:
			check(form.search(id) != null, id)
			seen[id] = true
	check_equal(seen.size(), 400)


func test_a_uuid_with_a_line_after_it_is_none() -> void:
	check_equal(Text.normalize_uuid("0193f2a4-7c1e-7abc-8def-0123456789ab\n"), "")


func test_locales() -> void:
	for pair: Array in [["fr_CA", "fr-CA"], ["en_US.UTF-8", "en-US"], ["de_DE@euro", "de-DE"], ["zh_hant_tw", "zh-Hant-TW"], ["C", ""], ["", ""], ["en_US_POSIX", "en-US-POSIX"], ["fr CA", ""], ["es_419", "es-419"]]:
		var from: String = pair[0]
		check_equal(Text.bcp47(from), pair[1], from)


func test_bytes_that_are_not_utf8_are_nothing_and_the_engine_is_not_asked() -> void:
	for text: String in ["", "abc", "é中😀 fin", "\u0080\u07ff\u0800\ud7ff\ue000\uffff"]:
		check_equal(Text.utf8(text.to_utf8_buffer()), text)
	for wrong: Array in [[0x41, 0], [0x80], [0xC3], [0xC3, 0x41], [0xE4, 0xB8], [0xE4, 0xB8, 0xAD, 0xAD], [0xED, 0xA0, 0x80], [0xF0, 0x9F, 0x98], [0xF0, 0x80, 0x80, 0x80], [0xC0, 0x80], [0xFF], [0xF4, 0x90, 0x80, 0x80], [0xC3, 0xA9, 0xA9]]:
		check_equal(Text.utf8(PackedByteArray(wrong)), "", str(wrong))


func test_a_long_text_takes_a_time_that_grows_with_its_length() -> void:
	var bytes := "é中😀a".repeat(100_000).to_utf8_buffer()
	var begin := Time.get_ticks_msec()
	check(Text.utf8(bytes) != "", "read")
	Text.truncate("😀".repeat(200_000), 200_001)
	Text.normalize_uuid("a".repeat(1_000_000))
	Text.is_placeholder_user_id("a".repeat(1_000_000))
	Text.bcp47("aa_".repeat(300_000))
	check(Time.get_ticks_msec() - begin < 1500, "%d ms" % (Time.get_ticks_msec() - begin))
