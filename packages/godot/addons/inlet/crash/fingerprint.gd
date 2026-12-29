extends RefCounted
## What makes two reports the same one, as `@inlet/shared/crash-core` says it (CR-020 to CR-022): the client sends the same
## one once a day (CR-099), and the server groups by the same rule. tests/examples/fingerprint.json holds both to it (GD-100).

const Json := preload("../core/json.gd")
const Text := preload("../core/text.gd")

const FRAMES := 5
const DEFAULT := "{{ default }}"

## In this order. The engine's `\w`, `\b` and `\d` are of ASCII alone, as those of JavaScript; its `\s` is not the same.
static var _normalizers: Array[Array] = [
	[_regex("\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|`(?:[^`\\\\]|\\\\.)*`"), "<str>"],
	[_regex("(?i)\\b[a-z][a-z0-9+.-]*://[^SPACES\"'<>]+"), "<url>"],
	[_regex("\\b[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+\\b"), "<email>"],
	[_regex("\\b\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?\\b"), "<ts>"],
	[_regex("(?i)\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b"), "<uuid>"],
	[_regex("\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b"), "<ip>"],
	[_regex("(?:[A-Za-z]:\\\\|\\\\\\\\)[^SPACES\"'<>|]+|(?:^|(?<=[SPACES(=:]))/[^SPACES\"'<>|]+"), "<path>"],
	[_regex("(?i)\\b(?:0x)?[0-9a-f]{8,}\\b"), "<hex>"],
	[_regex("(?<![\\w<])-?\\d+(?:\\.\\d+)?(?![\\w>])"), "<n>"],
	[_regex("[SPACES]+"), " "],
]


## With what JavaScript takes for a space.
static func _regex(pattern: String) -> RegEx:
	return RegEx.create_from_string(pattern.replace("SPACES", Text.SPACES))


## The fingerprint of an envelope, its keys as they are sent.
static func of(envelope: Dictionary) -> String:
	var measured: PackedStringArray = []
	for part: String in parts(envelope):
		measured.append("%d:%s" % [Text.utf16_length(part), part])
	return Text.sha256_hex("\n".join(measured))


static func parts(envelope: Dictionary) -> PackedStringArray:
	if not envelope.has("fingerprint"):
		return _default(envelope)
	var found: PackedStringArray = []
	for part: Variant in Json.list_of(envelope, "fingerprint"):
		var text := str(part)
		if text.lstrip(Text.SPACES).rstrip(Text.SPACES) == DEFAULT:
			found.append_array(_default(envelope))
		else:
			found.append("client:" + text)
	return found


static func _default(envelope: Dictionary) -> PackedStringArray:
	var found: PackedStringArray = ["kind:" + Json.text_of(envelope, "kind")]
	if envelope.has("exception"):
		var exception := Json.dictionary_of(envelope, "exception")
		found.append("type:" + Json.text_of(exception, "type"))
		found.append("msg:" + normalize(Json.text_of(exception, "message")))
		var frames := 0
		for one: Variant in Json.list_of(exception, "frames"):
			var frame: Dictionary = one
			if frame["inApp"] and frames < FRAMES:
				frames += 1
				found.append("frame:%s@%s" % [frame.get("function", "?"), _basename(Json.text_of(frame, "file"))])
	elif envelope.has("native"):
		var native := Json.dictionary_of(envelope, "native")
		found.append("fault:" + Json.text_of(native, "fault"))
		found.append("module:" + Json.text_of(native, "module"))
	elif envelope.has("exit"):
		var exit := Json.dictionary_of(envelope, "exit")
		found.append("exit:%s|%s|%s" % [Json.text_of(exit, "reason"), Json.text_of(exit, "signal"), Json.text_of(exit, "name")])
	return found


## CR-021. Of a message that was cut already: some of these patterns take a time that grows with its square.
static func normalize(message: String) -> String:
	var text := message
	for one: Array in _normalizers:
		var pattern: RegEx = one[0]
		text = pattern.sub(text, str(one[1]), true)
	return text.lstrip(Text.SPACES).rstrip(Text.SPACES)


static func _basename(file: String) -> String:
	return file.get_slice("?", 0).get_slice("#", 0).replace("\\", "/").get_file()
