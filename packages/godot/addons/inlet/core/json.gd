extends RefCounted
## JSON as `inlet-sdk` writes and reads it, and what is read from a stranger, taken by its type (9.4).

## Of objects and lists inside one another. The server takes 64 in what a project passes (`JSON_NESTING_MAX`), and an answer
## holds such a value some levels down. A bound also ends a list that holds itself.
const DEEPEST := 80
## Past it a decimal no longer tells one whole number from the next.
const LARGEST_WHOLE := 9007199254740992.0

static var _to_escape := RegEx.create_from_string("[\\x00-\\x1F\"\\\\]")


## The text of a value, or an empty one when it nests too deep. A whole number has no decimals, and one that is not finite is
## null, as in JavaScript. What JSON has no word for is written as the text Godot has for it: a module refuses it before.
static func write(value: Variant, depth: int = 0) -> String:
	match typeof(value):
		TYPE_STRING:
			var text: String = value
			return quote(text)
		TYPE_NIL:
			return "null"
		TYPE_BOOL, TYPE_INT:
			return str(value)
		TYPE_FLOAT:
			var number: float = value
			return _number(number)
		TYPE_DICTIONARY:
			var map: Dictionary = value
			var parts: PackedStringArray = []
			for key: Variant in map if depth < DEEPEST else {}:
				var one := write(map[key], depth + 1)
				if one == "":
					return ""
				parts.append(quote(str(key)) + ":" + one)
			return "{" + ",".join(parts) + "}" if depth < DEEPEST else ""
		TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY:
			var parts: PackedStringArray = []
			for item: Variant in value if depth < DEEPEST else []:
				var one := write(item, depth + 1)
				if one == "":
					return ""
				parts.append(one)
			return "[" + ",".join(parts) + "]" if depth < DEEPEST else ""
	return quote(str(value))


static func _number(number: float) -> String:
	if not is_finite(number):
		return "null"
	if absf(number) < 1e18 and number == floorf(number):
		return str(int(number))
	# The shortest text that reads back as the same number. `str` and `JSON.stringify` lose digits, or add some, on 4.5.
	return String.num_scientific(number)


## The engine's own leaves control characters as they are, and writes a vertical tab as `\v`, which is no JSON.
static func quote(text: String) -> String:
	if _to_escape.search(text) == null:
		return '"' + text + '"'
	var escaped := text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")
	if _to_escape.search(escaped) != null:
		for code: int in range(1, 32):
			escaped = escaped.replace(String.chr(code), "\\u%04x" % code)
	return '"' + escaped + '"'


## Null when it is not JSON, or nests too deep. A number without decimals is an `int`, though the engine makes a decimal of each
## (GD-061).
static func read(text: String) -> Variant:
	var json := JSON.new()
	if json.parse(text) != OK:
		return null
	var held := [json.data]
	return held[0] if _make_whole(held, 0) else null


static func _make_whole(list: Variant, depth: int) -> bool:
	if depth > DEEPEST:
		return false
	# One loop for both kinds: what `at` is differs, not what is done.
	var is_list := list is Array
	var array: Array = list if is_list else []
	var map: Dictionary = {} if is_list else list
	for at: Variant in (range(array.size()) if is_list else map.keys()):
		var value: Variant = array[at] if is_list else map[at]
		if value is float:
			var number: float = value
			if absf(number) > LARGEST_WHOLE or number != floorf(number):
				continue
			value = int(number)
		elif value is Array or value is Dictionary:
			if not _make_whole(value, depth + 1):
				return false
			continue
		else:
			continue
		if is_list:
			array[at] = value
		else:
			map[at] = value
	return true


## The keys of a dictionary of ours in the spelling given to a project, however deep (GD-011). What is under a key of `opaque`,
## named as it is in `value`, belongs to the project or its team and stays as it is.
static func snake(value: Variant, opaque: PackedStringArray = []) -> Variant:
	return _spell(value, opaque, _snake)


## The reverse, for what is sent.
static func camel(value: Variant, opaque: PackedStringArray = []) -> Variant:
	return _spell(value, opaque, _camel)


static func _spell(value: Variant, opaque: PackedStringArray, spell: Callable) -> Variant:
	if value is Array:
		var list: Array = value
		return list.map(func(one: Variant) -> Variant: return _spell(one, opaque, spell))
	if not value is Dictionary:
		return value
	var map: Dictionary = value
	var spelled := {}
	for key: Variant in map:
		var name := str(key)
		spelled[spell.call(name)] = map[key] if opaque.has(name) else _spell(map[key], opaque, spell)
	return spelled


# Not `to_snake_case`, which also parts a letter from a digit.
static func _snake(name: String) -> String:
	var spelled := ""
	for letter: String in name:
		spelled += "_" + letter.to_lower() if letter >= "A" and letter <= "Z" else letter
	return spelled


static func _camel(name: String) -> String:
	var parts := name.split("_")
	for at: int in range(1, parts.size()):
		parts[at] = parts[at].left(1).to_upper() + parts[at].substr(1)
	return "".join(parts)


# --- What a stranger may have written, by its type ---


static func dictionary_of(from: Dictionary, key: String) -> Dictionary:
	var value: Variant = from.get(key)
	return value if value is Dictionary else {}


static func list_of(from: Dictionary, key: String) -> Array:
	var value: Variant = from.get(key)
	return value if value is Array else []


static func text_of(from: Dictionary, key: String) -> String:
	var value: Variant = from.get(key)
	return value if value is String else ""


## -1 when there is none: every whole number kept or received here counts something.
static func whole_of(from: Dictionary, key: String) -> int:
	var value: Variant = from.get(key)
	return value if value is int else -1


static func yes_of(from: Dictionary, key: String) -> bool:
	var value: Variant = from.get(key)
	return value if value is bool else false
