class_name InletText
extends RefCounted
## The Markdown of a reply as BBCode (GD-084), read as `parseReply` of `@inlet/shared` reads it: paragraphs, bold, italic, lists,
## quotes, links and code, and nothing else. tests/examples/markdown.json holds both to the same.
##
## Every bracket that was written leaves as `[lb]` or `[rb]`, or percent-encoded in an address. So each tag of what comes out was
## put there by this file, and nobody's words become an image, an effect or a link of another kind.

const SPACES := preload("../core/text.gd").SPACES
## How deep bold, italic and links go inside one another.
const DEEPEST := 4
const LONGEST_ADDRESS := 2048

## A mark, or what is between two.
static var _token := RegEx.create_from_string("\\\\[!-/:-@\\[-`{-~]|`+|\\*+|_+|[\\[\\]\\\\]|[^\\\\`*_\\[\\]]+")
static var _parenthesis := RegEx.create_from_string("[()\\x01-\\x20]")
## Written in full. A server whose name has a bracket, as in IPv6, would not survive the encoding, and is no link.
static var _address := RegEx.create_from_string("(?i)\\A(?:https?://(?:[^/?#\\\\\\[\\]<>^|@]*@)?[^/?#\\\\\\[\\]<>^|@%:]+(?::[0-9]{0,5})?(?:[/?#].*)?|mailto:.*)\\z")
static var _word := RegEx.create_from_string("\\A[\\p{L}\\p{N}]")
static var _break := RegEx.create_from_string("\\r\\n?")
## After the backticks, a language at most: more words written there would be lost.
static var _fence := RegEx.create_from_string("\\A {0,3}(`{3,})[ \\t]*(?:([A-Za-z0-9_+#.-]+)[ \\t]*)?\\z")
static var _ticks := RegEx.create_from_string("\\A`+\\z")
static var _quoted := RegEx.create_from_string("\\A {0,3}> ?")
static var _item := RegEx.create_from_string("\\A[%s]*(?:[-*+]|([0-9]{1,9})[.)])[ \\t]+(?=[^%s])" % [SPACES, SPACES])


## What a `RichTextLabel` with `bbcode_enabled` shows. The metas of its links are addresses of `http`, `https` and `mailto` alone.
static func to_bbcode(markdown: String) -> String:
	return Reader.new().read(_break.sub(markdown, "\n", true).split("\n"))


## Lines into blocks.
class Reader:
	extends RefCounted
	var _blocks: PackedStringArray = []
	var _paragraph: PackedStringArray = []
	var _quote: PackedStringArray = []
	var _items: Array[PackedStringArray] = []
	var _is_ordered := false
	## A blank line leaves a list open: the next line says whether it goes on.
	var _has_gap := false

	func read(lines: PackedStringArray) -> String:
		var closers := _closers(lines)
		var at := 0
		while at < lines.size():
			var line := lines[at]
			var fence := InletText._fence.search(line)
			# A word after the backticks is the language only of a fence that closes: else it is what was said.
			if fence != null and (fence.get_string(2) == "" or closers[at] >= fence.get_string(1).length()):
				at = _code(lines, at, fence.get_string(1))
			else:
				_line(line)
			at += 1
		_flush()
		return "\n\n".join(_blocks)

	## For each line, the longest closing fence after it: found once, so that no opener searches to the end.
	static func _closers(lines: PackedStringArray) -> PackedInt32Array:
		var closers := PackedInt32Array()
		closers.resize(lines.size())
		var longest := 0
		for at: int in range(lines.size() - 1, -1, -1):
			closers[at] = longest
			var end := InletText._trimmed(lines[at])
			if InletText._ticks.search(end) != null:
				longest = maxi(longest, end.length())
		return closers

	## Where the fence that opens at a line ends.
	func _code(lines: PackedStringArray, from: int, fence: String) -> int:
		_flush()
		var code: PackedStringArray = []
		var at := from + 1
		while at < lines.size():
			var end := InletText._trimmed(lines[at])
			if end.begins_with(fence) and InletText._ticks.search(end) != null:
				break
			code.append(lines[at])
			at += 1
		_blocks.append("[code]%s[/code]" % InletText._escaped("\n".join(code)))
		return at

	func _line(line: String) -> void:
		var text := InletText._trimmed(line)
		var item := InletText._item.search(line)
		var number := item.get_string(1) if item != null else ""
		var is_listed := not _items.is_empty()
		var quote := InletText._quoted.search(line)
		if text == "":
			if is_listed:
				_has_gap = true
			else:
				_flush()
		elif quote != null:
			if _quote.is_empty():
				_flush()
			_quote.append(line.substr(quote.get_end()))
		# A numbered line is an item only when it says the number it will be given.
		elif item != null and (number == "" or number == str(_items.size() + 1 if is_listed and _is_ordered else 1)):
			if not is_listed or _is_ordered != (number != ""):
				_flush()
			_is_ordered = number != ""
			_has_gap = false
			_items.append(PackedStringArray([InletText._trimmed(line.substr(item.get_end()))]))
		elif is_listed and not _has_gap and (line.begins_with(" ") or line.begins_with("\t")):
			_items[-1].append(text)
		else:
			if _paragraph.is_empty():
				_flush()
			_paragraph.append(text)

	func _flush() -> void:
		if not _paragraph.is_empty():
			_blocks.append(InletText._inline("\n".join(_paragraph)))
		if not _quote.is_empty():
			_blocks.append("[indent]%s[/indent]" % InletText._inline(InletText._trimmed("\n".join(_quote))))
		if not _items.is_empty():
			var shown: PackedStringArray = []
			for lines: PackedStringArray in _items:
				var mark := "%d. " % (shown.size() + 1) if _is_ordered else "• "
				shown.append(mark + InletText._inline("\n".join(lines)).replace("\n", "\n  "))
			_blocks.append("[indent]%s[/indent]" % "\n".join(shown))
		_paragraph.clear()
		_quote.clear()
		_items.clear()
		_has_gap = false


class Frame:
	extends RefCounted
	var mark := ""
	## BBCode, each part whole.
	var parts: Array[String] = []


## One pass forward, with a stack no deeper than the nesting: a time that grows with the length alone. The first frame is the text itself.
static func _inline(source: String) -> String:
	var stack: Array[Frame] = [Frame.new()]
	var closings := _closings(source)
	# Up to where it was read, past the token when a link or code took more.
	var read := 0
	for token: RegExMatch in _token.search_all(source):
		if token.get_end() <= read:
			continue
		var at := maxi(token.get_start(), read)
		var text := source.substr(at, token.get_end() - at)
		var top := stack[-1]
		match text[0]:
			"\\":
				top.parts.append(_escaped(text.right(1)))
			"`":
				# A span is between two single ones. A longer run is what was typed.
				var end := source.find("`", at + 1) if text.length() == 1 else -1
				if end > 0 and source.substr(end + 1, 1) != "`":
					top.parts.append("[code]%s[/code]" % _escaped(source.substr(at + 1, end - at - 1)))
					read = end + 1
				else:
					top.parts.append(text)
			"*", "_":
				# Four or more is a row of them, not a mark.
				if text.length() > 3:
					top.parts.append(text)
				else:
					_emphasis(source, at, text, stack)
			"[":
				if stack.size() <= DEEPEST:
					_push(stack, "[")
				else:
					top.parts.append("[lb]")
			"]":
				var open := _find(stack, "[")
				var closing: int = closings.get(at + 1, -1)
				var address := source.substr(at + 2, closing - at - 2) if closing > 0 else ""
				if open < 0:
					top.parts.append("[rb]")
				elif address != "" and address.length() <= LONGEST_ADDRESS and _has_some(stack, open) and _address.search(address) != null:
					var shown := _take(stack, open)
					# No link inside a link: an earlier bracket that is still open was only a bracket.
					while _find(stack, "[") > 0:
						_drop(stack, _find(stack, "["))
					stack[-1].parts.append("[url=%s]%s[/url]" % [_encoded(address), shown])
					read = closing + 1
				else:
					# What opened inside it may still close further on.
					_drop(stack, open)
					stack[-1].parts.append("[rb]")
			_:
				top.parts.append(text)
	while stack.size() > 1:
		_drop(stack, stack.size() - 1)
	return "".join(PackedStringArray(stack[0].parts))


## One to three of the same mark, from `at`.
static func _emphasis(source: String, at: int, run: String, stack: Array[Frame]) -> void:
	var left := run.length()
	while left > 0:
		# Of `***`, the italic opened last closes first.
		var is_single := left == 1 or (stack[-1].mark == run[0] and left != 2)
		var mark := run[0] if is_single else run[0] + run[0]
		var before := source.substr(at - 1, 1) if at > 0 else ""
		var after := source.substr(at + mark.length(), 1)
		# `_` inside a word is part of it, as in the names code is full of.
		var is_of_words := run[0] == "_"
		var open := _find(stack, mark)
		if open > 0 and not _is_space(before) and not (is_of_words and _is_word(after)) and _has_some(stack, open):
			var tag := "i" if is_single else "b"
			var shown := _take(stack, open)
			stack[-1].parts.append("[%s]%s[/%s]" % [tag, shown, tag])
		elif open < 0 and stack.size() <= DEEPEST and not _is_space(after) and not (is_of_words and _is_word(before)):
			_push(stack, mark)
		else:
			stack[-1].parts.append(mark)
		at += mark.length()
		left -= mark.length()


static func _push(stack: Array[Frame], mark: String) -> void:
	var frame := Frame.new()
	frame.mark = mark
	stack.append(frame)


static func _find(stack: Array[Frame], mark: String) -> int:
	for at: int in range(stack.size() - 1, 0, -1):
		if stack[at].mark == mark:
			return at
	return -1


static func _has_some(stack: Array[Frame], at: int) -> bool:
	return not stack[at].parts.is_empty() or stack.size() > at + 1


## A mark that never closed is what was typed: it and what followed it go back to where it opened.
static func _drop(stack: Array[Frame], at: int) -> void:
	var frame := stack[at]
	stack.remove_at(at)
	stack[at - 1].parts.append(_escaped(frame.mark))
	stack[at - 1].parts.append_array(frame.parts)


## What a frame holds, off the stack, what was opened inside it and not closed becoming text.
static func _take(stack: Array[Frame], at: int) -> String:
	while stack.size() > at + 1:
		_drop(stack, stack.size() - 1)
	var frame: Frame = stack.pop_back()
	return "".join(PackedStringArray(frame.parts))


## Where each parenthesis closes: its own may be in pairs, and no space is in an address. Found once for all.
static func _closings(source: String) -> Dictionary[int, int]:
	var closings: Dictionary[int, int] = {}
	var open: Array[int] = []
	for found: RegExMatch in _parenthesis.search_all(source) if source.contains("](") else []:
		match found.get_string():
			"(":
				open.append(found.get_start())
			")":
				if not open.is_empty():
					closings[open.pop_back()] = found.get_start()
			_:
				open.clear()
	return closings


static func _escaped(text: String) -> String:
	var parts := text.split("[")
	for at: int in parts.size():
		parts[at] = parts[at].replace("]", "[rb]")
	return "[lb]".join(parts)


## Quotes too: a `RichTextLabel` looks for the end of a tag past what is between two of them.
static func _encoded(address: String) -> String:
	return address.replace("[", "%5B").replace("]", "%5D").replace('"', "%22").replace("'", "%27").replace("\\", "%5C")


static func _trimmed(text: String) -> String:
	return text.lstrip(SPACES).rstrip(SPACES)


static func _is_space(letter: String) -> bool:
	return letter == "" or SPACES.contains(letter)


static func _is_word(letter: String) -> bool:
	return _word.search(letter) != null
