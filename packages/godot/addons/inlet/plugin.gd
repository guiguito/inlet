@tool
extends EditorPlugin
## What the addon does in the editor (GD-002): the autoload, before the project's own, the settings with what each is for, and
## one question about call stacks. Nothing else of the project is changed.

const Settings := preload("core/settings.gd")

const NAME := "Inlet"
const AUTOLOAD := "autoload/Inlet"
const SCRIPT_PATH := "res://addons/inlet/inlet.gd"
const CALL_STACKS := "debug/settings/gdscript/always_track_call_stacks"

var _descriptions := Descriptions.new()


## At each start of the editor, since a setting that has its default is not in the project's file.
func _enter_tree() -> void:
	for name: String in Settings.ALL:
		var path := Settings.ROOT + name
		var about: Array = Settings.ALL[name]
		if not ProjectSettings.has_setting(path):
			ProjectSettings.set_setting(path, about[0])
		ProjectSettings.set_initial_value(path, about[0])
		ProjectSettings.set_as_basic(path, true)
		ProjectSettings.add_property_info({"name": path, "type": typeof(about[0]), "hint": about[2] if about.size() > 2 else PROPERTY_HINT_NONE, "hint_string": about[3] if about.size() > 2 else ""})
	add_inspector_plugin(_descriptions)
	_add_a_missing_autoload.call_deferred()


## For a plugin enabled by a line in project.godot, of which the editor tells nobody. Silent when the name is taken: whoever
## enables it in the editor is told.
func _add_a_missing_autoload() -> void:
	# Godot 4.6 and 4.7 may crash when an autoload is added while they look at the files for the first time. The names of classes
	# and the uids are known after it too.
	while is_inside_tree() and EditorInterface.get_resource_filesystem().is_scanning():
		await get_tree().process_frame
	if is_inside_tree() and not ProjectSettings.has_setting(AUTOLOAD) and _who_has_the_name() == "":
		add_autoload_singleton(NAME, SCRIPT_PATH)
		_put_first()


func _exit_tree() -> void:
	remove_inspector_plugin(_descriptions)


func _enable_plugin() -> void:
	var taken := _who_has_the_name()
	if taken != "":
		_tell("This project already has %s named Inlet, so that the addon could not add its own autoload. Rename yours, then disable and enable the addon under Project Settings, Plugins." % taken)
		return
	add_autoload_singleton(NAME, SCRIPT_PATH)
	_put_first()
	_ask_about_call_stacks()


## The settings stay, for whoever enables it again.
func _disable_plugin() -> void:
	if _is_ours():
		remove_autoload_singleton(NAME)


## The editor may have written it as a `uid://` (4.6 and 4.7 do).
static func _is_ours() -> bool:
	return ResourceUID.ensure_path(str(ProjectSettings.get_setting(AUTOLOAD, "")).trim_prefix("*")) == SCRIPT_PATH


static func _who_has_the_name() -> String:
	if ProjectSettings.has_setting(AUTOLOAD) and not _is_ours():
		return "an autoload"
	for one: Dictionary in ProjectSettings.get_global_class_list():
		if str(one["class"]) == NAME:
			return "a class"
	return ""


## GD-004: what goes wrong while the project's own autoloads load is only seen by one that came before.
func _put_first() -> void:
	var first := ProjectSettings.get_order(AUTOLOAD)
	for property: Dictionary in ProjectSettings.get_property_list():
		if str(property["name"]).begins_with("autoload/"):
			first = mini(first, ProjectSettings.get_order(str(property["name"])))
	if first < ProjectSettings.get_order(AUTOLOAD):
		ProjectSettings.set_order(AUTOLOAD, first - 1)
	if ProjectSettings.save() != OK:
		_tell("The project could not be saved. Move Inlet to the top of the list under Project Settings, Globals, Autoload.")


## GD-043: once for each project, whatever the answer.
func _ask_about_call_stacks() -> void:
	var editor := EditorInterface.get_editor_settings()
	if DisplayServer.get_name() == "headless" or ProjectSettings.get_setting(CALL_STACKS, false) == true or editor.get_project_metadata("inlet", "asked_about_call_stacks", false) == true:
		return
	editor.set_project_metadata("inlet", "asked_about_call_stacks", true)
	var dialog := ConfirmationDialog.new()
	dialog.title = "Inlet: keep call stacks in release builds?"
	dialog.dialog_text = (
		"A released game reports an error with the function and the line that caused it only if Godot keeps call stacks there. "
		+ "Without them, the errors of your players all look alike, and those of the engine are not captured.\n\n"
		+ "It costs a little time at each call of a script's function. You can change it at any time: Project Settings, "
		+ "Debug > Settings > GDScript > Always Track Call Stacks."
	)
	dialog.ok_button_text = "Keep call stacks"
	dialog.cancel_button_text = "Not now"
	dialog.confirmed.connect(_keep_call_stacks)
	_show(dialog)


func _keep_call_stacks() -> void:
	ProjectSettings.set_setting(CALL_STACKS, true)
	ProjectSettings.save()


func _tell(text: String) -> void:
	printerr("Inlet: ", text)
	if DisplayServer.get_name() != "headless":
		var dialog := AcceptDialog.new()
		dialog.title = NAME
		dialog.dialog_text = text
		_show(dialog)


func _show(dialog: AcceptDialog) -> void:
	dialog.dialog_autowrap = true
	dialog.visibility_changed.connect(func() -> void:
		if not dialog.visible:
			dialog.queue_free())
	EditorInterface.popup_dialog_centered(dialog, Vector2i(560, 0))


## Godot has no place for the description of a project's own setting. This writes each above its field, in the Project Settings.
class Descriptions:
	extends EditorInspectorPlugin

	func _can_handle(object: Object) -> bool:
		return object.get_class() == "SectionedInspectorFilter"

	func _parse_property(object: Object, _type: Variant.Type, name: String, _hint_type: PropertyHint, _hint_string: String, _usage: int, _wide: bool) -> bool:
		var about := _about(object, name)
		if about != "":
			var label := Label.new()
			label.text = about
			label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
			label.modulate.a = 0.7
			add_custom_control(label)
		return false

	# The inspector is told the name without the section it shows, `database_id` for five of them: what else is there says which.
	func _about(object: Object, name: String) -> String:
		var shown: PackedStringArray = []
		for property: Dictionary in object.get_property_list():
			shown.append(str(property["name"]))
		var about := ""
		var most := 0
		for full: String in Settings.ALL:
			if full.get_slice("/", full.count("/")) != name:
				continue
			var folder := full.trim_suffix(name)
			var others := Settings.ALL.keys().filter(func(other: String) -> bool: return other.begins_with(folder) and (folder != "" or not other.contains("/")))
			# The longest of those that are all there: what support has, feedback has too.
			if others.size() > most and others.all(func(other: String) -> bool: return shown.has(other.trim_prefix(folder))):
				most = others.size()
				about = Settings.ALL[full][1]
		return about
