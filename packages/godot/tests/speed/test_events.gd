extends "res://tests/analytics_case.gd"
## The budgets of 9.5 for analytics and config. Printed, and failed at three times each: this machine is not the phone they are for.


func _within(what: String, ms: float, budget_ms: float) -> void:
	print("      %s: %.3f ms, of %.2f" % [what, ms, budget_ms])
	check(ms <= budget_ms * 3.0, "%s took %.3f ms, of %.2f" % [what, ms, budget_ms])


static func _ms(since: int) -> float:
	return (Time.get_ticks_usec() - since) / 1000.0


func test_a_track_and_the_frames_of_a_flush_of_fifty() -> void:
	server.is_off = true
	await start({"batch_size": 100})
	await frames(10)
	var params := {"level": 12, "time": 41.5, "door": "red", "won": true, "note": "x".repeat(80)}
	var before_it := Time.get_ticks_usec()
	for number: int in 50:
		analytics.track("level_done", {"category": "game", "params": params})
	_within("track", _ms(before_it) / 50.0, 0.2)
	before_it = Time.get_ticks_usec()
	analytics._queue.write(analytics.MOST_ROWS)
	_within("writing the rows of a frame", _ms(before_it), 2.0)
	before_it = Time.get_ticks_usec()
	var batch := analytics._batch(analytics._queue.items, 256 * 1024, 1000)
	analytics._resolve(batch)
	var body := analytics._body(batch).to_utf8_buffer()
	_within("the body of %d events" % batch.size(), _ms(before_it), 2.0)
	check(body.size() > 1000, "no body")
	var results: Array = []
	before_it = Time.get_ticks_usec()
	analytics._hear({"status": 200, "reason": "", "retry_after": 0.0, "body": {"accepted": batch.size(), "rejected": results}}, batch)
	_within("the answer of a batch", _ms(before_it), 2.0)


func test_a_segment_read_in_a_frame() -> void:
	server.is_off = true
	await start()
	for number: int in 300:
		analytics.track("e", {"params": {"number": number, "text": "x".repeat(100)}})
	analytics._write()
	kill()
	await start({"flush_interval": 100.0})
	inlet._core.runs.look_again()
	analytics._queue.look_for_others()
	var before_it := Time.get_ticks_usec()
	analytics._queue.load_next()
	_within("a segment of a hundred", _ms(before_it), 2.0)
	check(analytics._queue.items.size() > 100, "nothing read")


func test_a_segment_read_into_a_full_queue() -> void:
	server.is_off = true
	await start()
	for number: int in 100:
		analytics.track("e", {"params": {"number": number}})
	analytics._write()
	kill()
	await start({"flush_interval": 100.0})
	for number: int in 1000:
		analytics.track("e", {"params": {"number": number}})
	analytics._write()
	inlet._core.runs.look_again()
	analytics._queue.look_for_others()
	var before_it := Time.get_ticks_usec()
	analytics._queue.load_next()
	_within("a segment into a full queue", _ms(before_it), 2.0)


func test_a_config_read_and_an_answer_of_half_a_megabyte() -> void:
	var values := {}
	for number: int in 500:
		values["parameter_%d" % number] = "x".repeat(1000)
	server.config = {"version": 1, "values": values, "experiments": {}, "live": ["parameter_1"], "etag": "one", "refreshIntervalSeconds": 3600, "warnings": []}
	game()
	var config := inlet.config
	config.init({"database_id": CONFIG, "defaults": {"parameter_1": "", "number": 3}})
	await enter()
	check(await config.ready(), "no answer")
	var before_it := Time.get_ticks_usec()
	for number: int in 1000:
		config.get_string("parameter_1")
	_within("a config read", _ms(before_it) / 1000.0, 0.01)
	var next := Json.dictionary_of(config._active, "values").duplicate()
	next["parameter_2"] = "new"
	var answer := config._active.duplicate()
	answer.merge({"values": next, "version": 2, "etag": "two"}, true)
	before_it = Time.get_ticks_usec()
	config._receive(answer, false)
	_within("an answer of 512 KB, staged and stored", _ms(before_it), 2.0)
	before_it = Time.get_ticks_usec()
	config.activate()
	_within("its activation", _ms(before_it), 2.0)
