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
