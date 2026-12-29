extends "res://tests/analytics_case.gd"
## What leaves as a web page closes (GD-034, AN-232), with a page that is none.


class Page:
	extends "res://addons/inlet/core/page.gd"
	var sent: Array[String] = []

	func send_and_leave(_path: String, _headers: Dictionary, body: String, _answered: Callable = Callable()) -> bool:
		var size := body.to_utf8_buffer().size()
		if _on_the_way + size > MOST_ON_THE_WAY:
			return false
		_on_the_way += size
		sent.append(body)
		return true


func test_the_events_take_the_room_the_reports_left() -> void:
	await start({"flush_interval": 100.0})
	await flush()
	await frames(10)
	for number: int in 20:
		analytics.track("e%d" % number, {"params": {"text": "x".repeat(250)}})
	var page := Page.new(server)
	# What crash sent in the same event of the page.
	page._on_the_way = 47 * 1024
	inlet._core.page = page
	analytics._page_hidden()
	var events := 0
	for body: String in page.sent:
		var read: Dictionary = Json.read(body)
		events += Json.list_of(read, "events").size()
	check(events > 5, "%d events left in %d bytes" % [events, page._on_the_way - 47 * 1024])
	check(page._on_the_way <= page.MOST_ON_THE_WAY, "too much")
	inlet._core.page = null
