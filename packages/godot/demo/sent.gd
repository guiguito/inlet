extends VBoxContainer
## What the SDK would send, as it happens: what it says of itself, and each payload as `before_send` sees it. A screen for
## your own debug builds.

const MOST := 200

var _whole: PackedStringArray = []

@onready var lines: ItemList = %Lines
@onready var whole: Label = %Whole


func _ready() -> void:
	lines.item_selected.connect(func(at: int) -> void: whole.text = _whole[at])
	Inlet.debug_message.connect(_on_said)
	Inlet.crash.before_send = see_report
	Inlet.analytics.before_send = see_event
	Inlet.feedback.before_send = see_submission
	Inlet.support.before_send = see_message


func see_report(report: Dictionary) -> Variant:
	_add("Crash report", report)
	return report


func see_event(event: Dictionary) -> Variant:
	_add("Event %s" % event.get("name"), event)
	return event


func see_submission(submission: Dictionary) -> Variant:
	_add("Feedback submission", submission)
	return submission


func see_message(message: Dictionary) -> Variant:
	_add("Support message", message)
	return message


func _on_said(message: String, detail: Variant) -> void:
	_add(message, detail)


func _add(title: String, detail: Variant) -> void:
	var text := title if detail == null else "%s\n%s" % [title, JSON.stringify(detail, "  ")]
	if _whole.size() == MOST:
		_whole.remove_at(0)
		lines.remove_item(0)
	_whole.append(text)
	lines.add_item(title)
