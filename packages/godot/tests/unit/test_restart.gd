extends "res://tests/crash_case.gd"
## A game that restarts itself, after an update or a change of language, is no unclean end (GD-046). With real processes.

const RESULT := "user://restarted"


func _restart_by(how: String) -> void:
	DirAccess.remove_absolute(RESULT)
	OS.create_process(OS.get_executable_path(), ["--headless", "--path", ProjectSettings.globalize_path("res://"), "-s", "res://tests/restarted.gd", "--", how])
	check(await until(func() -> bool: return FileAccess.file_exists(RESULT) and FileAccess.get_file_as_string(RESULT).ends_with("}"), 50.0), "no second run")
	var found: Variant = JSON.parse_string(FileAccess.get_file_as_string(RESULT))
	check_equal(found, {"dead": 0.0, "reports": 0.0, "marks": 1.0, "watches": true})
	# Until the second has left too: `clean` would take the folder from under it.
	check(await until(func() -> bool: return Inlet.Core.StoreFiles.new(FOLDER).keys("run-").is_empty()), "it left its mark")
	DirAccess.remove_absolute(RESULT)


func test_a_game_that_restarts_when_it_ends_is_no_unclean_end() -> void:
	await _restart_by("restart")


func test_a_game_that_starts_itself_again_and_quits_is_no_unclean_end() -> void:
	await _restart_by("instance")
