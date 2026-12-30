extends VBoxContainer
## Connects the demo to your Inlet. In your game you would fill Project Settings > Inlet once instead, and write none of this.

const KEPT := "user://demo.cfg"
const MODULES: PackedStringArray = ["crash", "analytics", "config", "feedback", "support"]

var _is_connected := false

@onready var base_url: LineEdit = %BaseUrl
@onready var key: LineEdit = %Key
@onready var go: Button = %Go
@onready var state: Label = %State


func _ready() -> void:
	go.pressed.connect(connect_to_inlet)
	var kept := ConfigFile.new()
	var is_kept := kept.load(KEPT) == OK
	base_url.text = str(kept.get_value("inlet", "base_url", ProjectSettings.get_setting("inlet/base_url", "")))
	key.text = str(kept.get_value("inlet", "publishable_key", ProjectSettings.get_setting("inlet/publishable_key", "")))
	for module: String in MODULES:
		_field(module).text = str(kept.get_value("inlet", module, ProjectSettings.get_setting("inlet/%s/database_id" % module, "")))
	if is_kept and base_url.text != "":
		connect_to_inlet()


func _field(module: String) -> LineEdit:
	return get_node("%" + module.capitalize())


func connect_to_inlet() -> void:
	if _is_connected:
		state.text = "Already connected. Restart the demo to change the address, the key or an ID."
		return
	# Consent first: analytics off and no installation ID until the player says yes. In your game, set these two off in the
	# Project Settings.
	ProjectSettings.set_setting("inlet/analytics/enabled", false)
	ProjectSettings.set_setting("inlet/config/installation_id", false)
	if not Inlet.setup({
		"base_url": base_url.text.strip_edges(), "publishable_key": key.text.strip_edges(),
		"auto_start": false,
	}):
		state.text = "Refused. The Output panel says why."
		return
	var started: PackedStringArray = []
	var refused: PackedStringArray = []
	for module: String in MODULES:
		var id := _field(module).text.strip_edges()
		if id == "":
			continue
		var one: RefCounted = Inlet.get(module)
		var options := {"database_id": id}
		if module == "crash":
			# So that each press on the Errors screen is sent: by default a device sends five reports an hour, and the same one
			# once a day. Your game leaves this out.
			options["dedupe"] = false
		var is_started: bool = one.call("init", options)
		(started if is_started else refused).append(module)
	_is_connected = not started.is_empty()
	state.text = "Started: %s." % (", ".join(started) if not started.is_empty() else "nothing")
	if not refused.is_empty():
		state.text += " Refused: %s. The Output panel says why." % ", ".join(refused)
	_keep()


func _keep() -> void:
	var kept := ConfigFile.new()
	kept.load(KEPT)
	kept.set_value("inlet", "base_url", base_url.text.strip_edges())
	kept.set_value("inlet", "publishable_key", key.text.strip_edges())
	for module: String in MODULES:
		kept.set_value("inlet", module, _field(module).text.strip_edges())
	kept.save(KEPT)
