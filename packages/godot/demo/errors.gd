extends VBoxContainer
## One button for each kind of error a game raises. See them in your crash database.

@onready var state: Label = %State


func _ready() -> void:
	(%Push as Button).pressed.connect(push)
	(%Engine as Button).pressed.connect(engine_error)
	(%Script as Button).pressed.connect(script_error)
	(%Shader as Button).pressed.connect(shader_error)
	(%Capture as Button).pressed.connect(capture)
	(%Words as Button).pressed.connect(words)
	(%Kill as Button).pressed.connect(kill)
	Inlet.crash.sent.connect(_on_sent)
	Inlet.crash.dropped.connect(_on_dropped)


func push() -> void:
	push_error("The demo's inventory has no room.")
	state.text = "Pushed."


func engine_error() -> void:
	get_node("NothingHere")
	state.text = "Asked for a node that is not there."


func script_error() -> void:
	var nothing: Node = null
	nothing.get_name()


func shader_error() -> void:
	var shader := Shader.new()
	shader.code = "shader_type canvas_item;\nvoid fragment() { COLOR = not_declared; }"
	var material_ := ShaderMaterial.new()
	material_.shader = shader
	var square := ColorRect.new()
	square.material = material_
	square.custom_minimum_size = Vector2(4, 4)
	add_child(square)
	get_tree().create_timer(0.5).timeout.connect(square.queue_free)
	state.text = "Compiled a shader with a mistake (nothing is compiled without a display)."


func capture() -> void:
	var id := Inlet.crash.capture_error("SaveFailed", "The save file could not be written.", {"tags": {"slot": "2"}})
	state.text = "Captured %s." % id


func words() -> void:
	var id := Inlet.crash.capture_message("The level took more than a minute to load.")
	state.text = "Captured %s." % id


## A game that dies: its next start reports the run as an unclean end. Not from the editor.
func kill() -> void:
	OS.kill(OS.get_process_id())


func _on_sent(_id: String, report: Dictionary, _envelope: Dictionary) -> void:
	state.text = "Sent: report %s." % report.get("report_id", "")


func _on_dropped(_id: String, reason: String, _detail: Variant) -> void:
	state.text = "Dropped: %s." % reason
