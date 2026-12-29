extends "res://addons/inlet/core/clock.gd"
## A clock that a test moves.

var ms := 1_800_000_000_000
var seconds := 100.0


func now() -> int:
	return ms


func ticks() -> float:
	return seconds


func pass_time(by: float) -> void:
	seconds += by
	ms += int(by * 1000.0)
