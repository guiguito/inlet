extends SceneTree
## A game that starts itself again, until test_restart.gd has read what the second run found:
## godot --headless -s res://tests/restarted.gd -- restart|instance|second

const Inlet := preload("res://addons/inlet/inlet.gd")


func _initialize() -> void:
	var how := OS.get_cmdline_user_args()[0]
	var inlet := Inlet.new()
	inlet.crash._can_watch = true
	inlet.setup({"base_url": "http://127.0.0.1:9", "publishable_key": "ipk_x", "version": "1"})
	inlet.crash.init({"database_id": "cdb_123456789012"})
	root.add_child(inlet)
	for _i: int in 5:
		await process_frame
	var again: PackedStringArray = ["--headless", "--path", ProjectSettings.globalize_path("res://"), "-s", "res://tests/restarted.gd", "--", "second"]
	match how:
		"restart":
			OS.set_restart_on_exit(true, again)
		"instance":
			OS.create_instance(again)
		"second":
			# The one before may still be leaving: Godot 4.5 on a Mac holds it for twenty seconds when the new one has no window.
			# The first look at what may be dead comes after seventy.
			var end := Time.get_ticks_msec() + 40_000
			while inlet._core.store.keys("run-").size() > 1 and Time.get_ticks_msec() < end:
				await create_timer(0.1).timeout
			inlet._core.runs.look_again()
			await create_timer(0.2).timeout
			FileAccess.open("user://restarted", FileAccess.WRITE).store_string(JSON.stringify({
				"dead": inlet._core.runs.dead.size(), "reports": inlet._core.store.keys("report-").size(), "marks": inlet._core.store.keys("run-").size(), "watches": inlet.crash.is_watching(),
			}))
	quit()
