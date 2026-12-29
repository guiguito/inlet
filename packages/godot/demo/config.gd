extends VBoxContainer
## The values your team publishes. With the activation "launch", a new answer waits until you use it: here by a button, in a
## game between two levels.

var _waiting: PackedStringArray = []

@onready var state: Label = %State
@onready var values: Label = %Values


func _ready() -> void:
	(%Refresh as Button).pressed.connect(refresh)
	(%Activate as Button).pressed.connect(activate)
	Inlet.config.updated.connect(_on_updated)
	Inlet.config.failed.connect(_on_failed)
	visibility_changed.connect(_show)


func refresh() -> void:
	state.text = "Fetching…"
	var is_ok: bool = await Inlet.config.refresh()
	if is_ok and _waiting.is_empty():
		state.text = "Up to date."
	_show()


func activate() -> void:
	var changed := Inlet.config.activate()
	_waiting = []
	state.text = "Changed: %s." % ", ".join(changed) if not changed.is_empty() else "Nothing changed."
	_show()


func _on_updated(_activated: PackedStringArray, staged: PackedStringArray) -> void:
	_waiting = staged
	if not staged.is_empty():
		state.text = "New values wait for %s." % ", ".join(staged)
	_show()


func _on_failed(reason: String, _detail: Variant) -> void:
	state.text = "Not fetched: %s." % reason


func _show() -> void:
	if not is_visible_in_tree():
		return
	var lines: PackedStringArray = []
	var all := Inlet.config.get_all()
	for key: Variant in all:
		var details := Inlet.config.get_details(str(key))
		lines.append("%s = %s  (%s)" % [key, JSON.stringify(details["value"]), details["source"]])
	values.text = "\n".join(lines) if not lines.is_empty() else "No values yet. Publish a parameter in your config database."
