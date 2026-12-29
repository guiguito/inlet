extends RefCounted
## When a module may send again on its route (GD-030, Foundations FD-012): one for each, so that a `429` stops nothing else.
## Every wait is of the engine's clock.

const Clock := preload("clock.gd")

## Between two requests of one queue: `await core.wait(Pacer.BETWEEN)`.
const BETWEEN := 0.1
const LONGEST := 300.0
## A `429` that does not say for how long.
const PAUSE := 60.0

var _clock: Clock
var _failures := 0
## Its own: a game that sets a seed counts on what the engine's dice give next.
var _dice := RandomNumberGenerator.new()
var _until := 0.0


func _init(clock: Clock) -> void:
	_clock = clock


func is_open() -> bool:
	return seconds_left() <= 0.0


func seconds_left() -> float:
	return maxf(_until - _clock.ticks(), 0.0)


## No answer, or one that says to try again: 1 s, then twice as long each time, up to five minutes. Up to half less, so that
## every game does not come back at once to a server that does.
func failed() -> void:
	_failures += 1
	_until = _clock.ticks() + minf(LONGEST, pow(2.0, mini(_failures, 20) - 1)) * _dice.randf_range(0.5, 1.0)


## `Retry-After`, of a `429` or a `503`. Up to a tenth more, for the same reason.
func paused(seconds: float) -> void:
	_until = _clock.ticks() + (seconds if seconds > 0.0 else PAUSE) * _dice.randf_range(1.0, 1.1)


func answered() -> void:
	_failures = 0
	_until = 0.0
