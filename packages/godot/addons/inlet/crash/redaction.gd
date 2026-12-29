class_name InletRedaction
extends RefCounted
## What a crash report's message looks like when it leaves (GD-044, CR-094, CR-113, CR-117). Each of these is a value for
## `Inlet.crash.redaction`; so is any function of the project that takes a message and returns one.

const REDACTED := "<redacted>"
const REPLACED := "<str>"

const Text := preload("../core/text.gd")

## What GDScript and the engine say, 4.5 to 4.8, with what they quote in it named by its kind:
##   id    a name: stays when it is written like an identifier.
##   key   the same, where the sentence names what it was a key of, as `base`, and that is no dictionary: a game keeps its
##         players' names there.
##   x     anything, a node's name or path among them: never stays.
##   path  stays under `res://`, which is the game's own.
##   type, base  the engine's word for a kind of value, with the script's file.
##   call  a function of an object, as the engine writes a callable.
##   code  the engine's own source.    n  a number.
##   where, why, json    one of the lists below.
## Whatever stands where, every character of a message is either one of these sentences' own or passed the rule of its kind.
## tests/examples/godot-shapes.json has what the engine really said, and tests/mistakes.gd makes it say it again.
const SHAPES: PackedStringArray = [
	# GDScript, in the editor and in debug exports.
	"Invalid access to property or key {key} on a base object of type '{base}'.",
	"Invalid access of index {key} on a base object of type: '{base}'.",
	"Invalid assignment of property or key {key} with value of type '{type}' on a base object of type '{base}'.",
	"Invalid assignment of property or key of type '{type}' with value of type '{type}' on a base object of type '{type}'.",
	"Invalid assignment of index {key} (on base: '{base}') with value of type '{type}'.",
	"Invalid assignment on read-only value (on base: '{type}').",
	"Out of bounds get index {key} (on base: '{base}')",
	"Out of bounds set index {key} (on base: '{base}')",
	"Cannot set value into property {key} (on base \"{base}\") because it is read-only.",
	"Error setting property {x} with value of type {type}.",
	"Cannot access member without instance.",
	"Invalid call. Nonexistent {where}.",
	"Invalid call to {where}. Expected {n} argument(s).",
	"Invalid type in {where}. Cannot convert argument {n} from {type} to {type}.",
	"Invalid type in {where}. The Object-derived class of argument {n} ({type}) is not a subclass of the expected argument class.",
	"Invalid type in {where}. The array of argument {n} ({type}) does not have the same element type as the expected typed array argument.",
	"Invalid type in {where}. The dictionary of argument {n} ({type}) does not have the same element type as the expected typed dictionary argument.",
	"Attempt to call {where} on a null instance.",
	"Attempt to call {where} on a const instance.",
	"Error calling GDScript utility function \"{call}()\": Value of type '{type}' can't provide a length.",
	"Error calling GDScript utility function \"{call}()\": {x}",
	"Error calling utility function \"{call}()\": {x}",
	"Callable unbinds {n} arguments, but called with {n}",
	"Invalid operands '{type}' and '{type}' in operator '{op}'.",
	"Division by zero error in operator '{op}'.",
	"Modulo by zero error in operator '{op}'.",
	"String formatting error: not enough arguments for format string.",
	"String formatting error: not all arguments converted during string formatting.",
	"Invalid cast: can't convert a non-object value to an object type.",
	"Invalid cast: could not convert value to '{type}'.",
	"Left operand of 'is' is a previously freed instance.",
	"Attempted to free a locked object (calling or emitting).",
	"Attempted to free a RefCounted object.",
	"Assertion failed.",
	"Assertion failed: {x}",
	"Stack overflow. Check for infinite recursion in your script.",
	"Trying to assign a non-object value to a variable of type '{type}'.",
	"Trying to assign invalid previously freed instance.",
	"Trying to assign value of type '{type}' to a variable of type '{type}'.",
	"Trying to assign a value of type \"{type}\" to a variable of type \"{type}\".",
	"Trying to assign an array of type \"{type}\" to a variable of type \"{type}\".",
	"Trying to assign a dictionary of type \"{type}\" to a variable of type \"{type}\".",
	"Trying to return value of type \"{type}\" from a function whose return type is \"{type}\".",
	"Trying to return a value of type \"{type}\" from a function whose return type is \"{type}\".",
	"Trying to return a value of type \"{type}\" where expected return type is \"{type}\".",
	"Trying to return an array of type \"{type}\" where expected return type is \"{type}\".",
	"Trying to return a dictionary of type \"{type}\" where expected return type is \"{type}\".",
	"Trying to return a previously freed instance.",
	"Trying to await on a freed object.",
	"Trying to cast a freed object.",
	"Trying to iterate on a null value.",
	"Trying to iterate on a previously freed object.",
	"Trying to call an async function without \"await\".",
	"Trying to get a return value of a method that returns \"void\"",
	"Cannot call method {id} on a null value.",
	"Cannot call method {id} on a previously freed instance.",
	"There was an error calling \"_iter_next\" on iterator object of type \"{type}\".",
	"There was an error calling \"_iter_get\" on iterator object of type \"{type}\".",
	"Unable to obtain iterator object of type '{type}' (but was obtained on first iteration?).",
	"Error connecting to signal: {id} during await.",
	"Trying to access non-existent autoload singleton {id}.",
	"Unable to iterate on object of type '{type}'.",
	"Unable to iterate on object of type '{type}' (type changed since first iteration?).",
	"Unable to obtain iterator object of type '{type}'.",
	"Parse Error: {x}",
	"Compile Error: {x}",
	# What the engine writes by itself when one of its checks fails.
	"Condition \"{code}\" is true.",
	"Condition \"{code}\" is true. {code}",
	"Parameter \"{code}\" is null.",
	"Required object \"{code}\" is null.",
	"Index {code} = {n} is out of bounds ({code} = {n}).",
	"Method/function failed.",
	"Method/function failed. {code}",
	# Nodes and scenes.
	"Node not found: {x} (relative to {x}).",
	"Node not found: {x} (absolute path attempted from {x}).",
	"Can't use get_node() with absolute paths from outside the active scene tree.",
	"Cannot get path of node as it is not in a scene tree.",
	"Can't add child {x} to itself.",
	"Can't add child {x} to {x}, already has a parent {x}.",
	"Can't add child {x} to {x} as it would result in a cyclic dependency since {x} is already a parent of {x}.",
	"Can't add sibling {x} to itself.",
	"Can't reparent {x} to itself.",
	"Child is not a child of this node.",
	"Node needs a parent to be reparented.",
	"Invalid owner. Owner must be an ancestor in the tree.",
	"Invalid new child index: {n}.",
	"Cannot add node {x} to a group with an empty name.",
	"Already in group: {id}.",
	"No path can be resolved between the nodes {x} and {x} as they share no common ancestor.",
	"Can't queue free a node when no SceneTree is available.",
	"Object is locked and can't be freed.",
	"Can't free a RefCounted object.",
	"No available SceneTree to create the Tween.",
	"The new scene node can't already be inside scene tree.",
	"Failed to instantiate scene state of {path}, node count is 0. Make sure the PackedScene resource is valid.",
	"Failed to load scene dependency: {path}. Make sure the required scene is valid.",
	"Unable to start the timer because it's not inside the scene tree. Either add it or set autostart to true.",
	"Node not inside tree. Use look_at_from_position() instead.",
	"Node origin and target are in the same position, look_at() failed.",
	"The up vector can't be zero, look_at() failed.",
	"Parent node is busy setting up children, {code}",
	"Parent node is busy adding/removing children, {code}",
	"Adding children to a node inside the SceneTree is only allowed from the main thread. {code}",
	"Removing children from a node inside the SceneTree is only allowed from the main thread. {code}",
	"Changing scene can only be done from the main thread.",
	"Animation not found: {id}.",
	"AnimationPlayer has no current animation.",
	# Signals and calls.
	"Can't emit non-existing signal {id}.",
	"Nonexistent signal: {id}.",
	"In Object of type '{type}': Attempt to connect nonexistent signal {id} to callable '{call}'.",
	"Signal {id} is already connected to given callable '{call}' in that object.",
	"Attempt to disconnect a nonexistent connection from {x}. Signal: {id}, callable: '{call}'.",
	"Disconnecting nonexistent signal {id} in {x}.",
	"Cannot connect to {id}: the provided callable is null.",
	"Cannot connect to {id} to callable '{call}': the callable object is null.",
	"Cannot disconnect from {id}: the provided callable is null.",
	"Trying to add already existing signal {id}.",
	"Error calling from signal {id} to callable: {why}.",
	"Error calling method from {id}: {why}.",
	"Error calling deferred method: {why}.",
	"Error calling method from {id}: Return type of callable must be boolean.",
	"The object does not have any 'meta' values with the key {id}.",
	"Invalid metadata identifier: {id}.",
	# Files and resources.
	"Cannot open file {path}.",
	"Cannot save file {path}.",
	"Cannot create file {path}.",
	"Failed to load script {path} with error \"{code}\".",
	"Failed loading resource: {path}.",
	"Failed loading resource: {path}. Make sure resources have been imported by opening the project in the editor at least once.",
	"No loader found for resource: {path} (expected type: {type})",
	"Resource file not found: {path} (expected type: {type})",
	"Can't load dependency: {path}.",
	"Cannot get class {id}.",
	"Couldn't open directory at path {path}.",
	"Cannot create DirAccess for path {path}.",
	"Cannot create FileAccess for path {path}.",
	"Can't get file as string from path {path}.",
	"Cannot change current directory to {path}.",
	"Could not create directory: {path}.",
	"Couldn't find the given section {x} and key {x}, and no default was given.",
	"Cannot erase nonexistent section {x}.",
	"Cannot erase nonexistent key {x} from section {x}.",
	"Request for nonexistent project setting: {x}.",
	"Parse JSON failed. Error at line {n}: {json}",
	"Converting circular structure to JSON.",
	"Failed to load image. Error {n}",
	"Not a PNG file",
	"Invalid URL scheme: {id}.",
	"Error parsing URL: {x}.",
	"HTTPRequest is processing a request. Wait for completion or cancel it before attempting a new one.",
	# Values.
	"Array is in read-only state.",
	"Dictionary is in read-only state.",
	"Can't take value from empty array.",
	"Maximum array recursion reached!",
	"Maximum dictionary recursion reached!",
	"The calculated index {n} is out of bounds (the array has {n} elements). Leaving the array untouched.",
	"Unable to convert array index {n} from '{type}' to '{type}'.",
	"Cannot represent {x} as a 64-bit signed integer, since the value is too large.",
	"Cannot represent {x} as a 64-bit signed integer, since the value is too small.",
	"Invalid hexadecimal notation character {x} ({x}) in string {x}.",
	"The Image width specified ({n} pixels) must be greater than 0 pixels.",
	"The Image height specified ({n} pixels) must be greater than 0 pixels.",
	"Can't get_pixel() on compressed image, sorry.",
	"Can't set_pixel() on compressed image, sorry.",
	"Thread must have been started to wait for its completion.",
	"The InputMap action {id} doesn't exist.",
	"The InputMap action {id} doesn't exist. Did you mean {id}?",
	# Shaders, whose names are the project's own.
	"Unknown identifier in expression: {id}.",
	"Invalid arguments to operator '{op}': {x}.",
	"No matching function found for: {x}.",
	"Expected {x}.",
	# C#, whose exceptions say these when the project gave no words of its own.
	"Object reference not set to an instance of an object.",
	"Index was outside the bounds of the array.",
	"Index was out of range. Must be non-negative and less than the size of the collection. (Parameter 'index')",
	"Attempted to divide by zero.",
	"Sequence contains no elements",
	"Collection was modified; enumeration operation may not execute.",
	"Unable to cast object of type '{class}' to type '{class}'.",
	"Specified cast is not valid.",
	"Cannot access a disposed object.",
]

const INNER: Dictionary[String, Array] = {
	"where": [
		"function {id} in base '{type}'", "function {id}", "static function {id} in type '{type}'", "'{type}' constructor",
		"utility function \"{call}()\"", "GDScript utility function \"{call}()\"",
	],
	"why": [
		"'{call}': Method expected {n} argument(s), but called with {n}", "'{call}': Cannot convert argument {n} from {type} to {type}",
		"'{call}': Method not found", "'{call}': Instance is null", "Callable unbinds {n} arguments, but called with {n}",
	],
	"json": [
		"Expected 'true', 'false', or 'null', got {x}", "Expected value, got '{code}'", "Expected key", "Expected ','", "Expected ':'",
		"Expected ']'", "Expected '}'", "Expected '}' or ','", "Expected 'EOF'", "Unexpected character", "Unterminated string",
		"Invalid escape sequence", "Malformed hex constant in string", "JSON structure is too deep",
	],
}

static var _rules: Dictionary[String, RegEx] = {
	# Past 23 characters, only without a digit: longer ones with digits are keys of a session or an account.
	"id": RegEx.create_from_string("\\A(?:[A-Za-z_]\\w{0,22}|[A-Za-z_]{24,64}|-?\\d{1,4})\\z"),
	"type": RegEx.create_from_string("\\A(?:null instance|previously freed|unknown|[A-Za-z_]\\w{0,63}(?:\\[[\\w, ]{1,130}\\])?(?: \\([\\w./ -]{1,64}\\))?)\\z"),
	"class": RegEx.create_from_string("\\A[A-Za-z_][\\w.+`]{0,127}\\z"),
	"call": RegEx.create_from_string("\\A(?:(?:null|\\w{1,64}(?:\\([\\w./ -]{1,64}\\))?)::)?(?:[A-Za-z_]\\w{0,63}|<anonymous lambda>(?:\\(lambda\\))?)\\z"),
	"code": RegEx.create_from_string("\\A(?!.*://)[ -?A-~]{1,400}\\z"),
	"op": RegEx.create_from_string("\\A[^\\w\\s'\"]{1,3}\\z|\\A(?:in|not|and|or|xor)\\z"),
	"n": RegEx.create_from_string("\\A-?\\d{1,10}(?:\\.\\d{1,10})?\\z"),
	"path": RegEx.create_from_string("\\A(?:res|uid)://(?!.*(?:\\.\\.|://))[^'\"@\\r\\n]{1,200}\\z"),
}

## By how the shapes begin, so that a message is held against a few of them, which are read when first needed: each is the texts
## around its kinds, and its kinds.
static var _by_start: Dictionary[String, Array] = {}
static var _inner: Dictionary[String, Array] = {}
static var _kind := RegEx.create_from_string("\\{(id|key|base|x|path|type|class|call|code|op|n|where|why|json)\\}")
const START := 5

## CR-117, as `redactPatterns`. tests/examples/patterns.json holds both to it.
static var _patterns: Array[Array] = [
	[_regex("(?i)\\b[a-z][a-z0-9+.-]*://[^SPACES]+"), "<url>"],
	[_regex("[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+"), "<email>"],
	[_regex("(^|[SPACES(<\"'])((?:[A-Za-z]:)?(?:[/\\\\][\\w.~%-]+){2,})"), "$1<path>"],
	[_regex("\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b"), "<ip>"],
	[_regex("\\b[A-Za-z0-9_-]{24,}\\b"), "<token>"],
]


static func _regex(pattern: String) -> RegEx:
	return RegEx.create_from_string(pattern.replace("SPACES", Text.SPACES))


## The default. A message that GDScript or the engine writes stays, without what a player may have typed or a node be named
## after; any other is `<redacted>`, those a project pushes itself among them.
static func by_shape(message: String) -> String:
	var text := _trimmed(message)
	if text == "":
		return ""
	for shape: Array in _shapes_of(text.left(START)):
		var kept := _held_against(text, shape)
		if kept != "":
			return kept
	return REDACTED


## For messages a project writes itself: addresses, paths, URLs and long keys become markers, and the rest stays. It removes
## the shapes it knows, and cannot promise that nothing else is personal: a player's name matches none.
static func by_pattern(message: String) -> String:
	var text := _trimmed(message)
	for one: Array in _patterns:
		var pattern: RegEx = one[0]
		text = pattern.sub(text, str(one[1]), true)
	return text


## Only the messages that one of these patterns finds, whole; the others are `<redacted>`.
static func except(patterns: Array[RegEx]) -> Callable:
	var safe := patterns.duplicate()
	return func(message: String) -> String:
		var text := _trimmed(message)
		if text == "" or safe.any(func(pattern: RegEx) -> bool: return pattern != null and pattern.search(text) != null):
			return text
		return REDACTED


## Every message as it is, for a project that knows that its own carry nothing personal.
static func keep(message: String) -> String:
	return message


static func _trimmed(message: String) -> String:
	return message.lstrip(Text.SPACES).rstrip(Text.SPACES)


static func _shapes_of(start: String) -> Array:
	if not _by_start.has(start):
		var shapes := Array(SHAPES).filter(func(shape: String) -> bool: return shape.left(START) == start)
		if shapes.is_empty():
			return shapes
		_by_start[start] = shapes.map(_read_shape)
	return _by_start[start]


## `[[text, text, …], [kind, …]]`, one text more than kinds.
static func _read_shape(shape: String) -> Array:
	var texts: PackedStringArray = []
	var kinds: PackedStringArray = []
	var from := 0
	for found: RegExMatch in _kind.search_all(shape):
		texts.append(shape.substr(from, found.get_start() - from))
		kinds.append(found.get_string(1))
		from = found.get_end()
	texts.append(shape.substr(from))
	return [texts, kinds]


## The message with what its kinds let stay, or nothing when it is not of this shape. Each text is looked for once, after the
## one before: a long message takes no longer than its length.
static func _held_against(message: String, shape: Array) -> String:
	var texts: PackedStringArray = shape[0]
	var kinds: PackedStringArray = shape[1]
	if kinds.is_empty():
		return message if message == texts[0] else ""
	if not message.begins_with(texts[0]):
		return ""
	var parts: PackedStringArray = []
	var at := texts[0].length()
	for number: int in kinds.size():
		var next := texts[number + 1]
		var is_last := number == kinds.size() - 1
		var end := message.length() - next.length() if is_last else message.find(next, at)
		if end < at or (is_last and not message.ends_with(next)):
			return ""
		parts.append(_of_kind(kinds[number], message.substr(at, end - at)))
		at = end + next.length()
	var base := kinds.find("base")
	var kept := texts[0]
	for number: int in kinds.size():
		var is_a_players := kinds[number] == "key" and (parts[base] == REPLACED or parts[base].begins_with("Dictionary"))
		kept += (REPLACED if is_a_players else parts[number]) + texts[number + 1]
	return kept


static func _of_kind(kind: String, value: String) -> String:
	if kind == "x":
		return REPLACED
	if INNER.has(kind):
		if not _inner.has(kind):
			_inner[kind] = INNER[kind].map(_read_shape)
		for shape: Array in _inner[kind]:
			var kept := _held_against(value, shape)
			if kept != "":
				return kept
		return REPLACED
	kind = {"key": "id", "base": "type"}.get(kind, kind)
	var bare := value
	if kind in ["id", "path"] and value.length() > 1 and value[0] in "'\"" and value.ends_with(value[0]):
		bare = value.substr(1, value.length() - 2)
	return value if _rules[kind].search(bare) != null else ("<path>" if kind == "path" else REPLACED)
