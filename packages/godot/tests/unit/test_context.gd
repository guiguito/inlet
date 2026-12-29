extends "res://tests/test_case.gd"

const Context := preload("res://addons/inlet/core/context.gd")


func test_versions_a_person_reads() -> void:
	for three: Array in [
		["macOS", "15.1.0", "15.1"], ["macOS", "27.0.0", "27.0"], ["macOS", "15.7.2", "15.7.2"], ["iOS", "18.1", "18.1"], ["Windows", "10.0.26100", "10.0.26100"],
		["Android", "15 (SDK 35 build 12960925)", "15"], ["Android", "11 (SDK 30)", "11"], ["Linux", "24.04.1 LTS (Noble Numbat)", "24.04.1"], ["Linux", "12 (bookworm)", "12"],
		["Linux", "#1 SMP PREEMPT_DYNAMIC Tue 12 Nov 2024", ""], ["Linux", "", ""],
	]:
		var name: String = three[0]
		var full: String = three[1]
		check_equal(Context.version_of(name, full), three[2], full)


func test_what_this_machine_says() -> void:
	check(Context.platform() in ["macos", "linux", "windows"], Context.platform())
	check_equal(Context.os()["name"], OS.get_name())
	check_equal(Context.runtime()["name"], "godot")
	var version: String = Context.runtime()["version"]
	check(str(Engine.get_version_info()["string"]).begins_with(version.trim_suffix(".0")), version)
	check(Context.architecture() != "", "architecture")


func test_one_version_in_the_code_and_the_plugin() -> void:
	var plugin := ConfigFile.new()
	plugin.load("res://addons/inlet/plugin.cfg")
	check_equal(plugin.get_value("plugin", "version"), Context.VERSION)
	check_equal(Context.sdk(), {"name": "inlet-godot", "version": Context.VERSION})


## GD-023, and the constraints of the plan: what tells one device from another is never read, and what is stored never opened as
## anything but text.
func test_what_the_addon_never_calls() -> void:
	var never := [
		"get_unique_id", "get_model_name", "get_processor_name", "get_cmdline", "get_environment", "get_video_adapter", "get_local_addresses", "get_local_interfaces",
		"get_connected_midi", "get_user_data_dir", "get_system_dir", "str_to_var", "bytes_to_var", "get_var(", "store_var(", "ResourceLoader", "JavaScriptBridge.eval", "OS.execute", "GDExtension", "push_error(",
	]
	var files := _scripts("res://addons/inlet")
	check(files.size() > 10, "found the scripts")
	for file: String in files:
		var script: GDScript = load(file)
		check(script != null and script.can_instantiate() or file.ends_with("plugin.gd"), file)
		var text := FileAccess.get_file_as_string(file)
		for call: String in never:
			check(not text.contains(call), "%s has %s" % [file, call])
		check(not text.contains("res://tests") and not text.contains("res://demo"), file)


static func _scripts(folder: String) -> PackedStringArray:
	var found: PackedStringArray = []
	for name: String in DirAccess.get_files_at(folder):
		if name.ends_with(".gd"):
			found.append(folder + "/" + name)
	for name: String in DirAccess.get_directories_at(folder):
		found.append_array(_scripts(folder + "/" + name))
	return found
