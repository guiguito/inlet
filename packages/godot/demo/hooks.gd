extends Node
## An autoload, below Inlet: hooks belong in one, since a hook lives as long as the node that holds it, and once that node is
## freed nothing leaves. It keeps what the SDK says of itself, and each payload as `before_send` sees it, for the "Sent" screen.

signal added(title: String, text: String)

const MOST := 200

## `[title, text]`, the oldest first.
var lines: Array[PackedStringArray] = []


func _ready() -> void:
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
	if lines.size() == MOST:
		lines.remove_at(0)
	lines.append(PackedStringArray([title, text]))
	added.emit(title, text)
