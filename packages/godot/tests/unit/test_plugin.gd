extends "res://tests/test_case.gd"
## The plugin in an editor of its own, on a project that enabled it by a line in project.godot (GD-002).

const PROJECT := "user://a-project/"
const THEIRS := 'Theirs="*res://theirs.gd"'
## A plugin of the project that turns ours off, as the checkbox does.
const SWITCH := """@tool
extends EditorPlugin
func _enter_tree() -> void:
	await get_tree().create_timer(0.5).timeout
	EditorInterface.set_plugin_enabled("inlet", false)
"""


func after() -> void:
	_remove(PROJECT)


static func _remove(folder: String) -> void:
	for name: String in DirAccess.get_directories_at(folder) if DirAccess.dir_exists_absolute(folder) else PackedStringArray():
		_remove(folder + name + "/")
	var here := DirAccess.open(folder)
	if here == null:
		return
	here.include_hidden = true
	for name: String in here.get_files():
		here.remove(name)
	DirAccess.remove_absolute(folder)


static func _copy(from: String, to: String) -> void:
	DirAccess.make_dir_recursive_absolute(to)
	for name: String in DirAccess.get_files_at(from):
		DirAccess.copy_absolute(from + name, to + name)
	for name: String in DirAccess.get_directories_at(from):
		_copy(from + name + "/", to + name + "/")


## Its autoloads, in order, after the editor was open on it.
func _open(autoload: String, is_turned_off: bool = false) -> String:
	_remove(PROJECT)
	_copy("res://addons/inlet/", PROJECT + "addons/inlet/")
	FileAccess.open(PROJECT + "theirs.gd", FileAccess.WRITE).store_string("extends Node\n")
	var more := ""
	if is_turned_off:
		more = ', "res://addons/switch/plugin.cfg"'
		DirAccess.make_dir_recursive_absolute(PROJECT + "addons/switch")
		FileAccess.open(PROJECT + "addons/switch/switch.gd", FileAccess.WRITE).store_string(SWITCH)
		FileAccess.open(PROJECT + "addons/switch/plugin.cfg", FileAccess.WRITE).store_string('[plugin]\nname="switch"\ndescription=""\nauthor=""\nversion="1"\nscript="switch.gd"\n')
	FileAccess.open(PROJECT + "project.godot", FileAccess.WRITE).store_string('config_version=5\n\n[autoload]\n\n%s\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/inlet/plugin.cfg"%s)\n' % [autoload, more])
	var editor := OS.create_process(OS.get_executable_path(), ["--headless", "--editor", "--path", ProjectSettings.globalize_path(PROJECT), "--quit-after", "400"])
	check(await until(func() -> bool: return not OS.is_process_running(editor), 50.0), "the editor did not end")
	return FileAccess.get_file_as_string(PROJECT + "project.godot").get_slice("[autoload]", 1).get_slice("[", 0).strip_edges()


func test_a_plugin_enabled_by_hand_has_its_autoload_and_it_is_the_first() -> void:
	var found := (await _open(THEIRS)).split("\n")
	check_equal(found.size(), 2)
	# Godot 4.6 and 4.7 write it by its `uid://`.
	check(found[0].begins_with('Inlet="*') and found[1] == THEIRS, str(found))


## Whichever way the editor wrote it.
func test_a_plugin_that_is_turned_off_takes_its_autoload_away() -> void:
	var uid := FileAccess.get_file_as_string("res://addons/inlet/inlet.gd.uid").strip_edges()
	check(uid.begins_with("uid://"), "no uid")
	for path: String in ["res://addons/inlet/inlet.gd", uid]:
		check_equal(await _open('Inlet="*%s"\n%s' % [path, THEIRS], true), THEIRS, path)


func test_an_autoload_of_the_project_with_that_name_stays() -> void:
	check_equal(await _open('Inlet="*res://theirs.gd"'), 'Inlet="*res://theirs.gd"')
