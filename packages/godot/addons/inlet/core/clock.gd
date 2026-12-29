extends RefCounted
## The two clocks (GD-030). A wait is counted by the engine's, which a system clock that is set back does not hold.


## Milliseconds since 1970: only dates what is sent and kept.
func now() -> int:
	return int(Time.get_unix_time_from_system() * 1000.0)


## Seconds since the engine started.
func ticks() -> float:
	return Time.get_ticks_msec() / 1000.0


## A moment, for `since`.
func moment() -> PackedFloat64Array:
	return [ticks(), now() / 1000.0]


## Seconds since a moment by both clocks, the longer: the engine's stands still while a phone sleeps, and the system's may be
## set back.
func since(then: PackedFloat64Array) -> float:
	return maxf(ticks() - then[0], now() / 1000.0 - then[1])


## Now, as the server reads a time.
func iso(ms: int = -1) -> String:
	var at := ms if ms >= 0 else now()
	return "%s.%03dZ" % [Time.get_datetime_string_from_unix_time(at / 1000), at % 1000]
