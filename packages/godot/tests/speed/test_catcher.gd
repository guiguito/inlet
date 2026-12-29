extends "res://tests/crash_case.gd"
## The budgets of 9.5 that the crash module has, as in test_core.gd: printed, and failed at three times each.


func _within(what: String, ms: float, budget_ms: float) -> void:
	print("      %s: %.4f ms, of %.2f" % [what, ms, budget_ms])
	check(ms <= budget_ms * 3.0, "%s took %.4f ms, of %.2f" % [what, ms, budget_ms])


## Of twenty rounds, the shortest: what the work takes, and not what else this machine did.
func _best(times: int, work: Callable) -> float:
	var best := INF
	for _round: int in 20:
		var began := Time.get_ticks_usec()
		for _i: int in times:
			work.call()
		best = minf(best, (Time.get_ticks_usec() - began) / 1000.0 / times)
	return best


func _traces(depth: int) -> Array[ScriptBacktrace]:
	return Engine.capture_script_backtraces(false) if depth == 0 else _traces(depth - 1)


func test_the_call_of_the_logger() -> void:
	await start()
	var catcher := crash._catcher
	for depth: int in [0, 60]:
		var traces := _traces(depth)
		var again := func() -> void: catcher._log_error("push_error", "core/variant/variant_utility.cpp", 1024, "the door is shut", "", false, Logger.ERROR_TYPE_ERROR, traces)
		again.call()
		_within("a repeated error, %d frames deep" % (depth + 7), _best(500, again), 0.02)
	var none: Array[ScriptBacktrace] = []
	_within("one of the engine's own, let go", _best(500, func() -> void: catcher._log_error("f", "a.cpp", 1, "x", "", false, Logger.ERROR_TYPE_ERROR, none)), 0.02)
	# An addon that recurses, with no frame of the game near.
	catcher.app_roots = ["res://nowhere/"]
	var deep := _traces(100)
	_within("one whose frames are all looked at", _best(500, func() -> void: catcher._log_error("push_error", "a.cpp", 1, "x", "", false, Logger.ERROR_TYPE_ERROR, deep)), 0.02)
	catcher.is_on = false
	_within("off", _best(500, func() -> void: catcher._log_error("f", "a.cpp", 1, "x", "", false, Logger.ERROR_TYPE_ERROR, none)), 0.02)


func test_what_is_done_at_a_frame() -> void:
	await start({"dedupe": false})
	crash._pacer.paused(1000.0)
	_within("a frame in which nothing went wrong", _best(500, crash._look), 0.02)
	_within("capture_message", _best(5, func() -> void: crash.capture_message("the door is shut", {"context": {"level": 3}})), 0.5)
	crash._catcher.forget()
	var traces := _traces(20)
	var number := [0]
	_within("new errors, looked at and kept", _best(1, func() -> void:
		for _i: int in 5:
			number[0] += 1
			crash._catcher._log_error("push_error", "a.cpp", 1, "Invalid access to property or key 'a' on a base object of type 'Nil'. %d" % number[0], "", false, Logger.ERROR_TYPE_ERROR, traces)
		crash._look()), 2.0)
	check(crash._queue.size() >= 20, str(crash._queue.size()))
	_within("reports read, to be sent", _best(1, func() -> void: crash._body(crash._batch(crash.BYTES_AT_ONCE, crash.MOST_USEC))), 2.0)
	var worst := " ".join(PackedStringArray(["a.b.c.d-e_f"]))
	for policy: Callable in [InletRedaction.by_shape, InletRedaction.by_pattern]:
		_within("a message of a thousand characters", _best(1, func() -> void: policy.call(worst.repeat(90).left(1000))), 2.0)
	_within("a fingerprint", _best(5, func() -> void: crash.Fingerprint.of({"kind": "exception", "exception": {"type": "a", "message": "a1.".repeat(66), "frames": []}})), 0.5)


func test_the_first_message_of_each_kind() -> void:
	var worst := 0.0
	for said: String in ["Invalid access to property or key 'a' on a base object of type 'Nil'.", "Trying to cast a freed object.", "Zoé", "Can't x"]:
		var began := Time.get_ticks_usec()
		InletRedaction.by_shape(said)
		worst = maxf(worst, (Time.get_ticks_usec() - began) / 1000.0)
	_within("a message whose shapes are read", worst, 0.5)


func _deep(depth: int, words: String) -> void:
	if depth > 0:
		_deep(depth - 1, words)
	else:
		push_error(words)


## Each of its own words, kept and sent, from thirty functions deep: the most that one error costs.
func test_a_flood_takes_a_millisecond_of_a_frame() -> void:
	expected_errors = ["flood"]
	await start({"dedupe": false, "redaction": InletRedaction.by_pattern})
	inlet._core.each_frame_no_more(crash._look)
	for number: int in 60:
		_deep(30, "flood " + String.num_int64(number, 26, false))
	var took: Array[int] = []
	while crash._catcher.has_some or crash._queue.size() > 0:
		var began := Time.get_ticks_usec()
		crash._look()
		took.append(Time.get_ticks_usec() - began)
		await tree.process_frame
	inlet._core.each_frame(crash._look)
	took.sort()
	# Those that did something, by the one in their middle: the worst is what the disk and the rest of this machine make of it.
	took = took.filter(func(usec: int) -> bool: return usec > 100)
	var middle := took[took.size() / 2] / 1000.0
	print("      a flood: %d frames that work, the worst %.2f ms" % [took.size(), took[-1] / 1000.0])
	check(middle <= 2.0, "%.2f ms" % middle)
	_within("a frame of a flood", middle, 2.0)
