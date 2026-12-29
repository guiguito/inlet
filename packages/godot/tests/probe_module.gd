extends "res://addons/inlet/core/module.gd"
## A module that writes down what it is told, for the tests of the seam that the five stand on.

var told: PackedStringArray = []


func _defaults() -> Dictionary:
	return {"timeout": 20.0, "before_send": null}


func options() -> Dictionary:
	return _options


func ping() -> bool:
	return _may(&"ping")


func _start() -> void:
	told.append("start")


func _first_frame() -> void:
	told.append("first frame")


func _runs_looked_at() -> void:
	told.append("runs")


func _away(may_send: bool) -> void:
	told.append("away, may send" if may_send else "away")


func _back(_seconds: float) -> void:
	told.append("back")


func _leave() -> void:
	told.append("leave")


func _forget() -> void:
	told.append("forget")


func _send_all() -> void:
	told.append("send all")
	await _core.wait(0.05)
	told.append("sent")


func _close() -> void:
	told.append("close")
