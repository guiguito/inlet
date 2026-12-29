extends RefCounted
## What the server takes of an event: `validateEvent` of `@inlet/shared` written again (GD-100, AN-222), held to it by
## tests/examples/events.json. What is not here is its sanitising: a string of Godot holds neither U+0000 nor half a pair.

const Json := preload("../core/json.gd")
const Text := preload("../core/text.gd")

const EVENT_BYTES := 8 * 1024
const MOST_EXPERIMENTS := 5
const MOST_PARAMS := 25
const LONGEST_VARIANT := 40
const LONGEST_PARAM := 256
const LONGEST_ATTRIBUTION := 128
const PLATFORMS: Array[String] = ["web", "ios", "android", "macos", "windows", "linux", "server", "other"]
## Keys the patterns allow and no event may carry: the server's JSON reader refuses a whole body that has one.
const RESERVED: Array[String] = ["__proto__", "constructor", "prototype"]
const FIELDS: Array[String] = [
	"eventId", "timestamp", "name", "category", "installationId", "userId", "sessionId", "attribution", "experiments",
	"params", "app", "platform", "os", "runtime", "locale", "country", "ephemeral", "sdk",
]
const NESTED: Dictionary[String, Array] = {"app": ["version", "build", "id"], "os": ["name", "version"], "runtime": ["name", "version"], "sdk": ["name", "version"]}
const OPTIONAL: Array[String] = ["category", "installationId", "userId", "sessionId", "attribution", "experiments", "params", "platform", "os", "runtime", "locale", "country", "ephemeral"]
const OPTIONAL_NESTED: Dictionary[String, Array] = {"app": ["build", "id"], "os": ["name", "version"], "runtime": ["name", "version"]}

## `{ok = true, event, warnings}`, the event as the server would keep it, or `{ok = false, code, field}`. `raw` is not changed.
static func validate(raw: Dictionary) -> Dictionary:
	var check := Check.new()
	var event := check.event(raw)
	if check.code != "":
		return {"ok": false, "code": check.code} if check.field == "" else {"ok": false, "code": check.code, "field": check.field}
	if Json.write(event).to_utf8_buffer().size() > EVENT_BYTES:
		return {"ok": false, "code": "event_too_large"}
	return {"ok": true, "event": event, "warnings": check.warnings}


class Check:
	extends RefCounted
	static var _name := RegEx.create_from_string("\\A[A-Za-z][A-Za-z0-9_.:-]{0,63}\\z")
	static var experiment_key := RegEx.create_from_string("\\A[A-Za-z0-9_.-]{1,40}\\z")
	static var _param_key := RegEx.create_from_string("\\A[A-Za-z_][A-Za-z0-9_.]{0,39}\\z")
	static var _time := RegEx.create_from_string("\\A([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\\.[0-9]+)?(?:[Zz]|[+-]([0-9]{2}):([0-9]{2}))\\z")
	static var _locale := RegEx.create_from_string("\\A[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\\z")
	static var _country := RegEx.create_from_string("\\A[A-Za-z]{2}\\z")
	## Of the first thing that is wrong.
	var code := ""
	var field := ""
	var warnings: Array[Dictionary] = []

	func refuse(at: String, with: String = "invalid_event") -> void:
		if code == "":
			code = with
			field = at

	func warn(with: String, at: String) -> void:
		warnings.append({"code": with, "field": at})

	func event(raw: Dictionary) -> Dictionary:
		var input := {}
		for key: Variant in raw:
			input[str(key)] = raw[key]
		for key: String in input:
			if not FIELDS.has(key):
				refuse(key, "unknown_field")
		for parent: String in NESTED:
			var value: Variant = input.get(parent)
			if value is Dictionary:
				var map: Dictionary = value
				map = map.duplicate()
				input[parent] = map
				for key: Variant in map:
					if not NESTED[parent].has(str(key)):
						refuse("%s.%s" % [parent, key], "unknown_field")
		# A null in an optional field is its absence.
		for key: String in OPTIONAL:
			if input.has(key) and input[key] == null:
				input.erase(key)
		for parent: String in OPTIONAL_NESTED:
			if input.get(parent) is Dictionary:
				var map: Dictionary = input[parent]
				for key: String in OPTIONAL_NESTED[parent]:
					if map.has(key) and map[key] == null:
						map.erase(key)

		var event := {"eventId": uuid(input, "eventId")}
		var timestamp := text(input.get("timestamp"), "timestamp", 64)
		if not is_rfc3339(timestamp):
			refuse("timestamp")
		event["timestamp"] = timestamp
		var name := text(input.get("name"), "name", 64)
		if _name.search(name) == null:
			refuse("name")
		event["name"] = name

		if input.has("category"):
			cut(input, event, "category", 32)
		if input.has("installationId"):
			event["installationId"] = uuid(input, "installationId")
		if input.has("userId"):
			var user: Variant = input["userId"]
			if not (user is String or user is StringName):
				refuse("userId")
			elif Text.is_placeholder_user_id(str(user)):
				warn("placeholder_user_id", "userId")
			else:
				event["userId"] = text(user, "userId", 128)
		if input.has("sessionId"):
			event["sessionId"] = uuid(input, "sessionId")
		if input.has("attribution"):
			cut(input, event, "attribution", LONGEST_ATTRIBUTION)
		if input.has("experiments"):
			experiments(input, event)
		if input.has("params"):
			params(input, event)
		app(input, event)
		rest(input, event)
		# After placeholders are dropped, an event still says whose it is (AN-012).
		if not event.has("installationId") and not event.has("userId"):
			refuse("", "missing_identity")
		return event

	func experiments(input: Dictionary, event: Dictionary) -> void:
		var all := object(input, "experiments")
		if all.size() > MOST_EXPERIMENTS:
			refuse("experiments")
			return
		var kept := {}
		for key: Variant in all:
			var name := str(key)
			var at := "experiments." + name
			if experiment_key.search(name) == null or RESERVED.has(name):
				refuse(at)
			kept[name] = text(all[key], at, LONGEST_VARIANT, false)
		if not kept.is_empty():
			event["experiments"] = kept

	func params(input: Dictionary, event: Dictionary) -> void:
		var all := object(input, "params")
		if all.size() > MOST_PARAMS:
			refuse("params")
			return
		var kept := {}
		for key: Variant in all:
			var name := str(key)
			var at := "params." + name
			if _param_key.search(name) == null or RESERVED.has(name):
				refuse(at)
			var value: Variant = all[key]
			match typeof(value):
				TYPE_STRING, TYPE_STRING_NAME:
					var words := str(value)
					if Text.utf16_length(words) > LONGEST_PARAM:
						warn("truncated", at)
						words = Text.truncate(words, LONGEST_PARAM)
					kept[name] = words
				TYPE_BOOL, TYPE_INT:
					kept[name] = value
				TYPE_FLOAT:
					var number: float = value
					if not is_finite(number):
						refuse(at)
					kept[name] = value
				_:
					# GD-051: nothing is turned into text by itself.
					refuse(at)
		if not kept.is_empty():
			event["params"] = kept

	func app(input: Dictionary, event: Dictionary) -> void:
		var given := object(input, "app")
		var kept := {"version": text(given.get("version"), "app.version", 64)}
		for name: String in ["build", "id"]:
			if given.has(name):
				kept[name] = text(given[name], "app." + name, 64, false)
		event["app"] = kept

	func rest(input: Dictionary, event: Dictionary) -> void:
		var platform: Variant = input.get("platform", "other")
		if not platform is String or not PLATFORMS.has(platform):
			refuse("platform")
		event["platform"] = platform
		for parent: String in ["os", "runtime"]:
			if input.has(parent):
				var given := object(input, parent)
				var kept := {}
				for name: String in ["name", "version"]:
					if given.has(name):
						kept[name] = text(given[name], "%s.%s" % [parent, name], 64 if parent == "os" and name == "version" else 32, false)
				event[parent] = kept
		if input.has("locale"):
			var locale := text(input["locale"], "locale", 35)
			if _locale.search(locale) == null:
				refuse("locale")
			event["locale"] = locale
		if input.has("country"):
			var country := text(input["country"], "country", 2)
			if _country.search(country) == null:
				refuse("country")
			event["country"] = country.to_upper()
		if input.has("ephemeral"):
			if not input["ephemeral"] is bool:
				refuse("ephemeral")
			event["ephemeral"] = input["ephemeral"]
		var sdk := object(input, "sdk")
		event["sdk"] = {"name": text(sdk.get("name"), "sdk.name", 64), "version": text(sdk.get("version"), "sdk.version", 32)}

	func uuid(input: Dictionary, key: String) -> String:
		var value: Variant = input.get(key)
		var normal := Text.normalize_uuid(str(value)) if value is String or value is StringName else ""
		if normal == "":
			refuse(key)
		return normal

	## A string within its bound, or the refusal of it.
	func text(value: Variant, at: String, most: int, is_required: bool = true) -> String:
		if not (value is String or value is StringName):
			refuse(at)
			return ""
		var words := str(value)
		if (is_required and words == "") or Text.utf16_length(words) > most:
			refuse(at)
		return words

	## Truncated rather than refused (AN-011); an empty string is no value.
	func cut(input: Dictionary, event: Dictionary, key: String, most: int) -> void:
		var value: Variant = input[key]
		if not (value is String or value is StringName):
			refuse(key)
			return
		var words := str(value)
		if Text.utf16_length(words) > most:
			warn("truncated", key)
			words = Text.truncate(words, most)
		if words != "":
			event[key] = words

	func object(input: Dictionary, key: String) -> Dictionary:
		var value: Variant = input.get(key)
		if value is Dictionary:
			return value
		refuse(key)
		return {}

	static func is_rfc3339(value: String) -> bool:
		var found := _time.search(value)
		if found == null:
			return false
		var year := found.get_string(1).to_int()
		var month := found.get_string(2).to_int()
		var day := found.get_string(3).to_int()
		if month < 1 or month > 12 or found.get_string(4).to_int() > 23 or found.get_string(5).to_int() > 59 or found.get_string(6).to_int() > 60:
			return false
		if found.get_string(7).to_int() > 23 or found.get_string(8).to_int() > 59:
			return false
		var days: int = [31, 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
		return day >= 1 and day <= days
