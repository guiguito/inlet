extends VBoxContainer
## What the SDK would send, as it happens: a screen for your own debug builds. It reads what `hooks.gd`, an autoload, gathers.

@onready var lines: ItemList = %Lines
@onready var whole: Label = %Whole


func _ready() -> void:
	lines.item_selected.connect(func(at: int) -> void: whole.text = str(lines.get_item_metadata(at)))
	for one: PackedStringArray in DemoHooks.lines:
		_add(one[0], one[1])
	DemoHooks.added.connect(_add)


func _add(title: String, text: String) -> void:
	if lines.item_count == DemoHooks.MOST:
		lines.remove_item(0)
	lines.set_item_metadata(lines.add_item(title), text)
