extends "res://tests/test_case.gd"
## The plugin in an editor of its own, on a project that enabled it by a line in project.godot (GD-002).

const PROJECT := "user://a-project/"
const THEIRS := 'Theirs="*res://theirs.gd"'
## A plugin of the project, loaded with ours, that turns it off as the checkbox does, or not, and then closes the editor: how many
## frames that takes is of the machine.
const CLOSER := """@tool
extends EditorPlugin
func _enter_tree() -> void:
	# Nobody finds the checkbox before the editor has looked at the files.
	while EditorInterface.get_resource_filesystem().is_scanning():
		await get_tree().process_frame
	await get_tree().create_timer(0.5).timeout
	if %s:
		EditorInterface.set_plugin_enabled("inlet", false)
	# The editor saves an autoload that went a second and a half later.
	await get_tree().create_timer(4.0).timeout
	get_tree().quit()
"""
## Its own among the versions that run at the same time.
var _name := "inlet-test-%s" % ProjectSettings.globalize_path("user://").md5_text()


func after() -> void:
	_remove(PROJECT)
	# What the editor keeps for it, on a Mac and on Linux.
	for engine: String in ["Godot", "godot"]:
		_remove(OS.get_data_dir() + "/%s/app_userdata/%s/" % [engine, _name])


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
	DirAccess.make_dir_recursive_absolute(PROJECT + "addons/closer")
	FileAccess.open(PROJECT + "addons/closer/closer.gd", FileAccess.WRITE).store_string(CLOSER % is_turned_off)
	FileAccess.open(PROJECT + "addons/closer/plugin.cfg", FileAccess.WRITE).store_string('[plugin]\nname="closer"\ndescription=""\nauthor=""\nversion="1"\nscript="closer.gd"\n')
	FileAccess.open(PROJECT + "project.godot", FileAccess.WRITE).store_string('config_version=5\n\n[application]\n\nconfig/name="%s"\n\n[autoload]\n\n%s\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/inlet/plugin.cfg", "res://addons/closer/plugin.cfg")\n' % [_name, autoload])
	var editor := OS.create_process(OS.get_executable_path(), ["--headless", "--editor", "--path", ProjectSettings.globalize_path(PROJECT)])
	if not await until(func() -> bool: return not OS.is_process_running(editor), 25.0):
		check(false, "the editor did not end")
		OS.kill(editor)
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
