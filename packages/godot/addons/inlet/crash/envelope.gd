extends RefCounted
## The crash envelope (Crash Reports 9.1), its keys in `snake_case` as a hook sees them, held to the bounds of the server.

const Json := preload("../core/json.gd")
const Text := preload("../core/text.gd")
const Catcher := preload("catcher.gd")

const MOST_BYTES := 64 * 1024
const MOST_CONTEXT_BYTES := 16 * 1024
const LONGEST_MESSAGE := 200
const MOST_FRAMES := 30
const MOST_TAGS := 20
const MOST_PARTS := 8
## Of objects and lists inside one another, the envelope being the first (CR-011).
const DEEPEST := 64
const EXTERNAL := "<external>"

## Under these, the keys are the project's (GD-011).
const OPAQUE: PackedStringArray = ["tags", "context"]
const PLATFORMS: PackedStringArray = ["node", "browser", "electron", "other"]
## CR-012.
const REQUIRED: Dictionary[String, String] = {
	"exception": "exception", "unhandled-rejection": "exception", "render-error": "exception", "message": "exception",
	"native": "native", "renderer-gone": "exit", "child-exit": "exit", "unclean-exit": "exit",
}
## The blocks of short texts and numbers, with the longest of each text; 0 is a number, -1 one that is not below zero.
const BLOCKS: Dictionary[String, Dictionary] = {
	"sdk": {"name": 64, "version": 32}, "release": {"version": 64, "build": 64, "channel": 32}, "os": {"name": 32, "version": 64, "arch": 16},
	"runtime": {"name": 32, "version": 32}, "user": {"id": 128}, "native": {"process": 32, "fault": 32, "module": 128, "dump_bytes": -1},
	"exit": {"code": 0, "signal": 16, "reason": 64, "name": 64, "last_uptime_ms": -1},
}
const FRAME := {"function": 128, "file": 128, "line": -1, "col": -1}

static var _kind := RegEx.create_from_string("\\A[a-z0-9]+(?:-[a-z0-9]+)*\\z")
static var _time := RegEx.create_from_string("\\A\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])T(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d{1,9})?)?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)\\z")
static var _exception := RegEx.create_from_string("\\A(?:Unhandled exception\\r?\\n)?([A-Za-z_][\\w.+`]*(?:Exception|Error))(?:: ([^\\r\\n]*))?(?:\\r?\\n|\\z)")
static var _method := RegEx.create_from_string("(?m)^   at ([^\\r\\n(]{1,300})\\([^\\r\\n]*?\\)(?: in ([^\\r\\n]{1,1000}):line (\\d{1,9}))?\\r?$")


## A copy with the fields the server knows, each of its kind and cut to its length (CR-096). What a project or a hook gives
## and a file holds may be anything: what does not fit is left out, and `problem` says when that was needed.
static func fit(given: Dictionary) -> Dictionary:
	var fitted := {}
	var id := Text.normalize_uuid(Json.text_of(given, "event_id")).replace("-", "")
	if id != "":
		fitted["event_id"] = id
	if _time.search(Json.text_of(given, "timestamp")) != null:
		fitted["timestamp"] = given["timestamp"]
	if PLATFORMS.has(Json.text_of(given, "platform")):
		fitted["platform"] = given["platform"]
	var kind := Json.text_of(given, "kind")
	if kind.length() <= 32 and _kind.search(kind) != null:
		fitted["kind"] = kind
	for name: String in BLOCKS:
		if given.get(name) is Dictionary:
			var block := _block(Json.dictionary_of(given, name), BLOCKS[name])
			if not block.is_empty():
				fitted[name] = block
	if given.get("exception") is Dictionary:
		fitted["exception"] = _fit_exception(Json.dictionary_of(given, "exception"))
	for name: String in ["installation_id", "session_id"]:
		var uuid := Text.normalize_uuid(Json.text_of(given, name))
		if uuid != "":
			fitted[name] = uuid
	var tags := fit_tags(Json.dictionary_of(given, "tags"))
	if not tags.is_empty():
		fitted["tags"] = tags
	if given.get("context") is Dictionary:
		fitted["context"] = given["context"]
	var parts: Array[String] = []
	for part: Variant in _list_of(given.get("fingerprint")):
		var text := Text.truncate(str(part), 128)
		if text != "" and parts.size() < MOST_PARTS:
			parts.append(text)
	if not parts.is_empty():
		fitted["fingerprint"] = parts
	return fitted


static func fit_tags(given: Dictionary) -> Dictionary:
	var tags := {}
	for key: Variant in given:
		var name := Text.truncate(str(key), 64)
		if name != "" and (tags.size() < MOST_TAGS or tags.has(name)):
			tags[name] = Text.truncate(str(given[key]), 256)
	return tags


static func _fit_exception(given: Dictionary) -> Dictionary:
	var frames: Array[Dictionary] = []
	for one: Variant in _list_of(given.get("frames")):
		if one is Dictionary and frames.size() < MOST_FRAMES:
			var frame: Dictionary = one
			var fitted := _block(frame, FRAME)
			fitted["in_app"] = Json.yes_of(frame, "in_app")
			frames.append(fitted)
	return {
		"type": Text.truncate(Json.text_of(given, "type"), 128), "message": Text.truncate(Json.text_of(given, "message"), LONGEST_MESSAGE),
		"handled": not _is_no(given.get("handled")), "frames": frames,
	}


## A value of another kind cannot be compared with `false`.
static func _is_no(value: Variant) -> bool:
	return value is bool and value == false


static func _block(given: Dictionary, bounds: Dictionary) -> Dictionary:
	var block := {}
	for name: String in bounds:
		var most: int = bounds[name]
		var value: Variant = given.get(name)
		if most > 0 and (value is String or value is StringName) and str(value) != "":
			block[name] = Text.truncate(str(value), most)
		elif most <= 0 and (value is int or value is float):
			var number: float = value
			if is_finite(number) and absf(number) < Json.LARGEST_WHOLE:
				block[name] = maxi(int(number), 0) if most < 0 else int(number)
	return block


static func _list_of(value: Variant) -> Array:
	if value is PackedStringArray:
		var texts: PackedStringArray = value
		return Array(texts)
	return value if value is Array else []


## Why the server would refuse it, or nothing. Of an envelope that `fit` gave.
static func problem(envelope: Dictionary) -> String:
	for name: String in ["event_id", "timestamp", "kind", "sdk", "release"]:
		if not envelope.has(name):
			return "%s is missing, or is not what it should be" % name
	if not Json.dictionary_of(envelope, "release").has("version"):
		return "the release has no version"
	var needed: String = REQUIRED.get(envelope["kind"], "")
	if needed != "" and not envelope.has(needed):
		return "kind %s needs a block %s" % [envelope["kind"], needed]
	if envelope.has("native") and Json.dictionary_of(envelope, "native").size() < 3:
		return "a native block needs process, fault and module"
	for name: String in ["os", "runtime"]:
		if envelope.has(name) and not Json.dictionary_of(envelope, name).has("name"):
			return "%s has no name" % name
	if envelope.has("context"):
		if _is_deeper(envelope["context"], DEEPEST - 1):
			return "context nests deeper than %d levels" % (DEEPEST - 1)
		if Json.write(envelope["context"]).to_utf8_buffer().size() > MOST_CONTEXT_BYTES:
			return "context exceeds 16 KiB"
	# Without these it cannot be as long, and to write it takes as long as all the rest.
	if (envelope.has("context") or envelope.has("tags")) and Json.write(envelope).to_utf8_buffer().size() > MOST_BYTES:
		return "the envelope exceeds 64 KiB"
	return ""


static func _is_deeper(value: Variant, levels: int) -> bool:
	if not (value is Dictionary or value is Array):
		return false
	if levels == 0:
		return true
	var inside: Array = []
	if value is Dictionary:
		var map: Dictionary = value
		inside = map.values()
	else:
		inside = value
	return inside.any(func(one: Variant) -> bool: return _is_deeper(one, levels - 1))


## CR-119: whether the run or its session ended with this.
static func is_crash(envelope: Dictionary) -> bool:
	var kind := Json.text_of(envelope, "kind")
	if kind == "exception":
		return _is_no(Json.dictionary_of(envelope, "exception").get("handled"))
	return kind in ["unhandled-rejection", "native", "unclean-exit", "renderer-gone"]


## GD-043: the frames of the language that failed, the SDK's own left out. A trace that has only those is of nobody: C# calls
## the addon through the engine.
static func frames(traces: Array[ScriptBacktrace], language: String, catcher: Catcher) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	var chosen: ScriptBacktrace = null
	for trace: ScriptBacktrace in traces:
		var is_ours := range(trace.get_frame_count()).all(func(at: int) -> bool: return trace.get_frame_file(at).begins_with(Catcher.ADDON))
		if not is_ours and (chosen == null or trace.get_language_name() == language):
			chosen = trace
	for at: int in chosen.get_frame_count() if chosen != null else 0:
		if found.size() == MOST_FRAMES:
			break
		var file := chosen.get_frame_file(at)
		if not file.begins_with(Catcher.ADDON):
			found.append(frame(chosen.get_language_name(), chosen.get_frame_function(at), file, chosen.get_frame_line(at), catcher))
	return found


static func frame(language: String, function: String, file: String, line: int, catcher: Catcher) -> Dictionary:
	var is_in_app := catcher.is_in_app(file)
	if language != Catcher.CSHARP or function == "push_error":
		return {"function": function, "file": file if is_in_app else EXTERNAL, "line": maxi(line, 0), "in_app": is_in_app}
	var method := Catcher.method_of(function)
	var found := {"function": method, "file": EXTERNAL, "line": maxi(line, 0), "in_app": is_in_app or Catcher.is_method_of_the_game(method)}
	if is_in_app:
		found["file"] = file
	elif found["in_app"]:
		# The folder is of the machine that built the game, and never leaves.
		var name := file.replace("\\", "/").get_file()
		if name.ends_with(".cs"):
			found["file"] = name
		else:
			found.erase("file")
	return found


## GD-041: an exception of C# that nothing caught, which the engine logs as the text .NET has for it: `{type, message, frames}`,
## or nothing when the text is none. Its frames are in the text, those of the backtrace being of who logged it.
static func of_csharp(text: String, catcher: Catcher) -> Dictionary:
	var found := _exception.search(text)
	if found == null or not text.contains("\n   at "):
		return {}
	var methods: Array[Dictionary] = []
	for one: RegExMatch in _method.search_all(text):
		if methods.size() < MOST_FRAMES:
			methods.append(frame(Catcher.CSHARP, one.get_string(1), one.get_string(2), one.get_string(3).to_int(), catcher))
	return {"type": found.get_string(1), "message": found.get_string(2), "frames": methods}
