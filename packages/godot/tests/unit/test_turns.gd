extends "res://tests/crash_case.gd"
## What the autoload does for all modules at one moment: a change of person, and work that is given out over the frames.

const Core := preload("res://addons/inlet/core/core.gd")
const Store := preload("res://addons/inlet/core/store.gd")
const StoreFiles := preload("res://addons/inlet/core/store_files.gd")


func test_what_went_wrong_in_a_frame_is_of_who_was_there() -> void:
	await start(ONCE)
	inlet.set_user_id("alice")
	var session := inlet._core.identity.session_id(true)
	crash.capture_message("hers")
	inlet.reset()
	inlet.set_user_id("bob")
	crash.capture_message("his")
	var found := await reports(2)
	for report: Dictionary in found:
		var is_hers: bool = report["sessionId"] == session
		check_equal(Json.dictionary_of(report, "user"), {"id": "alice" if is_hers else "bob"}, str(exception(report)))
	check(str(found[0]["sessionId"]) != str(found[1]["sessionId"]), "two sessions")


func test_one_thing_in_each_frame_then_what_the_store_has_left() -> void:
	var node := Node.new()
	tree.root.add_child(node)
	var store := StoreFiles.new(FOLDER)
	var core := Core.new(node, store)
	var done: PackedStringArray = []
	for name: String in ["a", "b"]:
		core.in_turn(func() -> void: done.append(name))
	store.write("message-r-1-d", {"n": 1})
	store.write("message-r-1-d", {"n": 2}, true)
	await frames(1)
	check_equal(done, PackedStringArray(["a"]))
	check(not store._late.is_empty(), "both in one frame")
	await frames(2)
	check_equal(done, PackedStringArray(["a", "b"]))
	check(await until(func() -> bool: return store._late.is_empty()), "nobody did it")
	await frames(2)
	check(not tree.process_frame.is_connected(core._take_a_turn) and not tree.process_frame.is_connected(core._tidy_some), "a frame costs something")
	# A game that ends while somebody still has a turn.
	core.in_turn(func() -> void: done.append("late"))
	core.no_more_turns()
	node.free()
	await frames(2)
	check(not done.has("late"), "after the end")


## A browser: one entry, where a file has a copy of the one before beside it.
class Shelf:
	extends Store
	var held: Dictionary[String, String] = {}

	func _init() -> void:
		_lasts = true

	func _load(key: String) -> String:
		return held.get(key, "")

	func _save(key: String, text: String) -> bool:
		held[key] = text
		return true

	func _exists(key: String) -> bool:
		return held.has(key)

	func _list() -> Dictionary[String, int]:
		var found: Dictionary[String, int] = {}
		for key: String in held:
			found[key] = held[key].length()
		return found


func test_a_value_written_again_counts_once_in_a_browser_and_twice_on_a_disk() -> void:
	var shelf := Shelf.new()
	var disk := StoreFiles.new(FOLDER)
	for store: Store in [shelf, disk]:
		for _i: int in 3:
			check(store.write("config-d", {"x": "x".repeat(92)}), "written")
	check_equal([shelf._sizes["config-d"], disk._sizes["config-d"]], [100, 200])
