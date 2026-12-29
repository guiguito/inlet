extends Control
## The demo's frame: a row of buttons, one screen at a time, and text at twice the size. Each screen is a scene of its own,
## with its script, that you can copy into your game.

const SCREENS: PackedStringArray = ["Connect", "Consent", "Form", "Support", "Config", "Errors", "Sent"]

@onready var nav: HFlowContainer = %Nav
@onready var size_button: Button = %Size
@onready var scroll: ScrollContainer = %Scroll


func _ready() -> void:
	var group := ButtonGroup.new()
	for name_: String in SCREENS:
		var button := Button.new()
		button.text = name_
		button.name = name_ + "Tab"
		button.toggle_mode = true
		button.button_group = group
		button.custom_minimum_size = Vector2(96, 44)
		button.pressed.connect(show_screen.bind(name_))
		nav.add_child(button)
	size_button.toggled.connect(_set_large)
	show_screen("Connect")
	var first: Button = nav.get_child(0)
	first.grab_focus()


## What no control with focus is near, such as a long text, is reached by PageUp and PageDown, or the pad's shoulders.
func _input(event: InputEvent) -> void:
	var by := 0
	var pad := event as InputEventJoypadButton
	if event.is_action_pressed(&"ui_page_down", true) or (pad != null and pad.pressed and pad.button_index == JOY_BUTTON_RIGHT_SHOULDER):
		by = 1
	elif event.is_action_pressed(&"ui_page_up", true) or (pad != null and pad.pressed and pad.button_index == JOY_BUTTON_LEFT_SHOULDER):
		by = -1
	if by != 0:
		scroll.scroll_vertical += by * int(scroll.size.y * 0.8)
		get_viewport().set_input_as_handled()


func show_screen(wanted: String) -> void:
	for name_: String in SCREENS:
		var screen: Control = get_node("%" + name_)
		screen.visible = name_ == wanted
	var button: Button = nav.get_node(wanted + "Tab")
	button.button_pressed = true
	scroll.scroll_vertical = 0


func _set_large(is_large: bool) -> void:
	var larger := Theme.new()
	larger.default_font_size = 32 if is_large else 16
	theme = larger
