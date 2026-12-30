extends "res://tests/test_case.gd"
## What a person or the team wrote, in a real `RichTextLabel` (GD-084): what it shows, and the links it reports.

## Every tag of the documentation's "BBCode in RichTextLabel", with what it takes.
const TAGS: PackedStringArray = [
	"b", "i", "u", "s", "code", "char=41", "p", "p align=center", "br", "hr", "hr width=50%", "center", "left", "right", "fill", "indent", "url", "url=javascript:alert(1)", "url=file:///etc/passwd",
	"url={\"a\": 1}", "hint=\"x\"", "hint=x", "img", "img=10x10", "img width=10", "font=res://a.ttf", "font name=res://a.ttf size=4", "font_size=90", "dropcap font_size=9", "opentype_features=a", "otf=a", "lang=fr", "color=red",
	"bgcolor=red", "fgcolor=red", "outline_size=9", "outline_color=red", "table=2", "table=2,center", "cell", "cell=2", "cell bg=red", "ul", "ul bullet=x", "ol", "ol type=a", "lb", "rb", "lrm", "rlm", "lre", "rle", "lro", "rlo", "pdf",
	"alm", "lri", "rli", "fsi", "pdi", "zwj", "zwnj", "wj", "shy", "pulse", "pulse freq=1.0", "wave", "wave amp=50.0", "tornado", "shake", "fade", "rainbow", "rainbow freq=1.0", "matrix", "ghost",
]

var label: RichTextLabel
var metas: Array[Variant] = []


func before() -> void:
	label = RichTextLabel.new()
	label.bbcode_enabled = true
	label.scroll_active = false
	label.size = Vector2(4000, 600)
	label.meta_clicked.connect(func(meta: Variant) -> void:
		if not metas.has(meta):
			metas.append(meta))
	tree.root.add_child(label)


func after() -> void:
	label.free()


func _shown(bbcode: String) -> String:
	label.text = bbcode
	return label.get_parsed_text()


## The metas of the first line, clicked from its beginning to its end, each once in its order.
func _links(bbcode: String) -> Array[Variant]:
	label.text = bbcode
	await frames(2)
	metas.clear()
	for x: int in range(1, mini(label.get_content_width(), 4000), 4):
		for is_pressed: bool in [true, false]:
			var click := InputEventMouseButton.new()
			click.button_index = MOUSE_BUTTON_LEFT
			click.position = Vector2(x, 10)
			click.global_position = click.position
			click.pressed = is_pressed
			tree.root.push_input(click)
	return metas.duplicate()


func test_the_examples_of_the_shared_code() -> void:
	for one: Dictionary in examples("markdown"):
		var source: String = one["in"]
		check_equal(InletText.to_bbcode(source), one["out"], source.c_escape())


## Nothing of ours is left out of what the label shows, whatever was written: each tag of the result was one of ours.
func test_a_label_shows_every_example_as_it_was_meant() -> void:
	var ours := RegEx.create_from_string("\\[/?(?:b|i|code|indent|url)\\]|\\[url=[^\\]]*\\]")
	for one: Dictionary in examples("markdown"):
		var bbcode: String = InletText.to_bbcode(str(one["in"]))
		var meant := ours.sub(bbcode, "", true).replace("[lb]", "\u0002").replace("[rb]", "]").replace("\u0002", "[")
		check_equal(_shown(bbcode).replace("\t", "").replace("\u0001", ""), meant.replace("\t", "").replace("\u0001", ""), bbcode.c_escape())


func test_every_tag_of_a_label_stays_the_characters_that_were_written() -> void:
	for tag: String in TAGS:
		var name := tag.get_slice(" ", 0).get_slice("=", 0)
		for written: String in ["[%s]x[/%s]" % [tag, name], "[%s]" % tag, "[/%s]" % name, "[[%s]]" % tag, "[lb]%s]" % tag, "[%s" % tag, "[ %s ]x" % tag]:
			var plain := written.replace("_", "\\_")
			check_equal(_shown(InletText.to_bbcode(plain)), written, written)
			var code := "`%s`" % written
			check_equal(_shown(InletText.to_bbcode(code)), written, code)
			check_equal(_shown(InletText.to_bbcode("```\n%s\n```" % written)), written, "a fence of " + written)
	check(await _links(InletText.to_bbcode("[url=https://a.example]x[/url] [url]https://a.example[/url]")) == [], "a link by a tag")


func test_brackets_in_text_and_links_stay_text_and_only_safe_links_are_links() -> void:
	for address: String in ["https://a.example", "HTTP://a.example/x", "mailto:a@b.example", "https://a.example/(b)"]:
		check_equal(await _links(InletText.to_bbcode("[x](%s)" % address)), [address])
	# A meta is the whole address, encoded, whatever it holds.
	for pair: Array in [
		["https://a.example/[/url][img]res://icon.svg[/img]", "https://a.example/%5B/url%5D%5Bimg%5Dres://icon.svg%5B/img%5D"],
		["https://a.example/\"][b]", "https://a.example/%22%5D%5Bb%5D"], ["https://a.example/'][b]'", "https://a.example/%27%5D%5Bb%5D%27"],
		["https://a.example/\\\"]", "https://a.example/%5C%22%5D"], ["https://a.example/{\"a\":1}", "https://a.example/{%22a%22:1}"],
		["https://a.example/=tooltip=x", "https://a.example/=tooltip=x"],
	]:
		var address: String = pair[0]
		var bbcode := InletText.to_bbcode("[x](%s) y" % address)
		check_equal(await _links(bbcode), [pair[1]], address)
		check_equal(_shown(bbcode), "x y", address)
	for address: String in ["javascript:alert(1)", "JAVASCRIPT:x", "data:text/html,x", "file:///etc/passwd", "res://a.tscn", "user://a", "//a.example", "steam://run/1", "https:a", "https://[img]/x", "vbscript:x", " https://a.example", "ht\ttps://a.example"]:
		var bbcode := InletText.to_bbcode("[x](%s)" % address)
		check_equal(await _links(bbcode), [], address)
		check_equal(_shown(bbcode), "[x](%s)" % address)
	check_equal(await _links(InletText.to_bbcode("[a [b](https://b.example) c](https://a.example)")), ["https://b.example"])
	check_equal(await _links(InletText.to_bbcode("[[img]res://icon.svg[/img]](https://a.example)")), ["https://a.example"])


func test_marks_that_are_nested_or_broken_leave_no_tag_open() -> void:
	for source: String in ["**a *b** c*", "***a", "[**a](https://a.example)**", "**[a**](https://a.example)", "_[*a_](https://a.example)*", "`[b](https://a.example)", "> **a\n\nb**", "- **a\n- b**", "**`a**`", "[`a](https://a.example)`"]:
		var bbcode := InletText.to_bbcode(source)
		for tag: String in ["b", "i", "code", "url", "indent"]:
			check_equal(bbcode.count("[%s]" % tag) + bbcode.count("[%s=" % tag), bbcode.count("[/%s]" % tag), "%s in %s" % [tag, bbcode])
		check_equal(_shown(bbcode + "\n\n[wave]end[/wave]").right(3), "end")


func test_the_time_grows_with_the_length_alone() -> void:
	for unit: String in ["*", "**", "***", "_", "`", "[", "]", "(", ">", "> ", "- ", "\\", "\n", " ", "*_", "**a", "a*", "_a ", "`*", "[*", "[]", "[](", "[a](", "[a](((", "](", "**[_", "```\n", "```a\n", "````a\n```\n", "1. a\n", "- a\n\n", "[a](https://a.example/", "[a](https://a.example) ", "[lb]", "` a", "[b]", "\t", "a [", "\\["]:
		var times: Array[int] = []
		# Again when it looks slow: another program may have had the processor.
		for _look: int in 4:
			times.clear()
			for count: int in [10_000, 40_000]:
				var source := unit.repeat(count)
				var best := 1 << 60
				for _again: int in 2:
					var began := Time.get_ticks_usec()
					InletText.to_bbcode(source)
					best = mini(best, Time.get_ticks_usec() - began)
				times.append(best)
			if times[1] < maxi(times[0] * 9, 60_000):
				break
		# Four times the text. What grows with its square would take sixteen times as long.
		check(times[1] < maxi(times[0] * 9, 60_000), "%s: %s us" % [unit.c_escape(), times])
		check(times[0] < 1_000_000, "%s: %s us" % [unit.c_escape(), times])
