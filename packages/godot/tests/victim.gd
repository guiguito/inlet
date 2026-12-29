extends SceneTree
## A run of a game that captured a report and could not send it, until test_crash.gd kills it:
## godot --headless -s res://tests/victim.gd -- <url> <key> <crash database>

const Inlet := preload("res://addons/inlet/inlet.gd")


func _initialize() -> void:
	var asked := OS.get_cmdline_user_args()
	var inlet := Inlet.new()
	inlet.crash._can_watch = true
	inlet.setup({"base_url": asked[0], "publishable_key": asked[1], "version": "0.9", "send_from_editor": true})
	inlet.crash.init({"database_id": asked[2]})
	inlet.crash._pacer.paused(1000.0)
	root.add_child(inlet)
	await process_frame
	await process_frame
	inlet.crash.capture_error("LastWords", "kept")
	await process_frame
	await process_frame
	FileAccess.open("user://victim-is-ready", FileAccess.WRITE).store_string("yes")
