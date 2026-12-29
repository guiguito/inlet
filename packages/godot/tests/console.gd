extends Logger
## What is printed for the developer: errors, and warnings.

var errors: PackedStringArray = []
var warnings: PackedStringArray = []


func _log_message(message: String, error: bool) -> void:
	if error and message.begins_with("Inlet: "):
		errors.append(message)


func _log_error(_function: String, _file: String, _line: int, code: String, rationale: String, _editor: bool, type: int, _traces: Array[ScriptBacktrace]) -> void:
	if type == ERROR_TYPE_WARNING:
		warnings.append(rationale if rationale != "" else code)
