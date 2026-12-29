extends SceneTree
## A run of a game that writes without end, until test_store.gd kills it: godot --headless -s res://tests/writer.gd -- <folder> <run>

const StoreFiles := preload("res://addons/inlet/core/store_files.gd")


func _initialize() -> void:
	var asked := OS.get_cmdline_user_args()
	var store := StoreFiles.new(asked[0])
	var number := 0
	while true:
		number += 1
		store.write("shared", {"by": asked[1], "number": number, "filling": "é".repeat(number % 4000)})
		store.write("own-" + asked[1], {"number": number, "filling": "x".repeat(number % 9000)})
		store.append("events-%s-1-d" % asked[1], [{"number": number, "filling": "é".repeat(number % 50)}])
