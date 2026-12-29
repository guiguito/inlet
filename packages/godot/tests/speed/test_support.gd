extends "res://tests/support_case.gd"
## The budget of a frame (9.5), for what support does of its own accord. Printed, and failed at three times.


func _within(what: String, work: Callable, budget_ms: float) -> void:
	var best := INF
	for _i: int in 10:
		var began := Time.get_ticks_usec()
		work.call()
		best = minf(best, (Time.get_ticks_usec() - began) / 1000.0)
	print("      %s: %.3f ms, of %.2f" % [what, best, budget_ms])
	check(best <= budget_ms * 3.0, "%s took %.3f ms, of %.2f" % [what, best, budget_ms])


func test_the_work_of_a_frame() -> void:
	await start()
	var one := support.open_conversation("one")
	one.changed.connect(func(_snapshot: Dictionary) -> void: pass)
	await pass_time(3.0)
	var entry := {"id": "ent_1", "position": 1, "kind": "reply", "at": "2026-12-29T10:00:00.000Z", "text": "some words", "markdown": "some words", "author": "Sam", "messageId": null, "attachments": [{"id": "sat_1", "name": "a.webp", "type": "image/webp", "bytes": 5, "width": 5, "height": 5}]}
	var hundred: Array[Dictionary] = []
	for number: int in 100:
		hundred.append(InletSupport.entry_of(entry.merged({"id": "ent_%d" % number, "position": number + 1}, true)))
	_within("a hundred entries of an answer", func() -> void:
		for _number: int in 100:
			InletSupport.entry_of(entry), 2.0)
	support._held[one._at].entries = hundred
	_within("a snapshot of a hundred entries", func() -> void:
		support._changed()
		one.get_snapshot(), 2.0)
	_within("a message written", func() -> void: one.send("two"), 2.0)
	support._look(support._client)
	_within("the look of each second", func() -> void: support._look(support._client), 0.2)
	_within("a reply of a thousand characters as BBCode", func() -> void: InletText.to_bbcode("Try the **[key](https://example.com/key)**, _not_ `[img]` words. ".repeat(16)), 2.0)
