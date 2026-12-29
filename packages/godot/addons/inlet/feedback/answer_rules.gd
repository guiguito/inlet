extends RefCounted
## FR-195: what `validateAnswers` of `@inlet/shared` decides, with the names of GD-011. tests/examples/answers.json holds both
## to it (GD-100).

const Json := preload("../core/json.gd")
const Text := preload("../core/text.gd")

const QUESTIONS: Array[String] = ["choice", "text", "email", "screenshot"]
const MOST_ATTACHMENTS := 5
const LONGEST_EMAIL := 254
## The one of an answer's four shapes, and what the server calls it.
const WIRE: Dictionary[String, String] = {"option_id": "optionId", "option_ids": "optionIds", "value": "value", "attachment_ids": "attachmentIds"}

# `\s` of JavaScript, which the engine's library does not have: `Text.SPACES`.
static var _email: RegEx


static func _email_pattern() -> RegEx:
	if _email == null:
		var no := Text.SPACES + "@,;:<>\"()\\[\\]\\\\"
		_email = RegEx.create_from_string("\\A[^%s]+@[^%s.]+(\\.[^%s.]+)+\\z" % [no, no, no])
	return _email


static func _map(value: Variant) -> Dictionary:
	return value if value is Dictionary else {}


## Every question of these pages, in their order.
static func questions(definition: Dictionary) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	for page: Variant in Json.list_of(definition, "pages"):
		for element: Variant in Json.list_of(_map(page), "elements"):
			var one := _map(element)
			if QUESTIONS.has(Json.text_of(one, "type")):
				found.append(one)
	return found


## `{ok, answers, attachment_ids}`, the answers as the server stores them, or `{ok, details}` with `{question_id, code, message}`.
static func validate(definition: Dictionary, input: Dictionary) -> Dictionary:
	var details: Array[Dictionary] = []
	var answers := {}
	var attachments: Array = []
	var asked := questions(definition)
	var ids := asked.map(func(question: Dictionary) -> String: return Json.text_of(question, "id"))
	for id: Variant in input:
		if not ids.has(str(id)):
			details.append({"question_id": str(id), "code": "unknown_question", "message": "This form version has no question %s." % id})
	for question: Dictionary in asked:
		var id := Json.text_of(question, "id")
		var found := _answer(question, input.get(id), input.has(id))
		if found.has("code"):
			found["question_id"] = id
			details.append(found)
		elif not found.is_empty():
			answers[id] = found
			attachments.append_array(Json.list_of(found, "attachment_ids"))
	if attachments.size() > MOST_ATTACHMENTS:
		details.append({"code": "too_many_attachments", "message": "A submission may reference at most %d screenshots." % MOST_ATTACHMENTS})
	var seen := {}
	for attachment: Variant in attachments:
		if seen.has(attachment):
			details.append({"code": "attachment_reference_invalid", "message": "Screenshot %s is referenced more than once." % attachment})
			break
		seen[attachment] = true
	if not details.is_empty():
		return {"ok": false, "details": details}
	return {"ok": true, "answers": answers, "attachment_ids": attachments}


## The stored answer, `{code, message}` when it is wrong, or nothing when the question is rightly unanswered.
static func _answer(question: Dictionary, raw: Variant, is_there: bool) -> Dictionary:
	var label := Json.text_of(question, "label")
	var missing: Dictionary = {"code": "missing_required_answer", "message": "\"%s\" needs an answer." % label} if Json.yes_of(question, "required") else {}
	if not is_there:
		return missing
	var given: Dictionary = raw if raw is Dictionary else {}
	match Json.text_of(question, "type"):
		"choice":
			return _choice(question, given, missing)
		"text", "email":
			var value: Variant = given.get("value")
			if not (value is String or value is StringName):
				return {"code": "invalid_answer", "message": "\"%s\" expects a value." % label}
			var text := str(value).lstrip(Text.SPACES).rstrip(Text.SPACES)
			if text == "":
				return missing
			if question["type"] == "email":
				if Text.utf16_length(text) > LONGEST_EMAIL or _email_pattern().search(text) == null:
					return {"code": "invalid_email", "message": "\"%s\" needs a valid email address." % label}
				return {"type": "email", "value": text}
			var most := Json.whole_of(question, "max_length")
			if most >= 0 and Text.utf16_length(text) > most:
				return {"code": "answer_too_long", "message": "\"%s\" accepts at most %d characters." % [label, most]}
			if not Json.yes_of(question, "multiline") and (text.contains("\n") or text.contains("\r")):
				return {"code": "invalid_answer", "message": "\"%s\" accepts a single line." % label}
			return {"type": "text", "value": text}
		_:
			var list: Variant = _list(given.get("attachment_ids"))
			if list == null:
				return {"code": "invalid_answer", "message": "\"%s\" expects an attachment_ids array." % label}
			var found: Array = list
			if found.is_empty():
				return missing
			var most := Json.whole_of(question, "max_count")
			if most >= 0 and found.size() > most:
				return {"code": "too_many_attachments", "message": "\"%s\" accepts at most %d screenshots." % [label, most]}
			return {"type": "screenshot", "attachment_ids": found}


static func _choice(question: Dictionary, given: Dictionary, missing: Dictionary) -> Dictionary:
	var label := Json.text_of(question, "label")
	var is_single := Json.text_of(question, "selection") == "single"
	var list: Variant = null
	if given.get("option_id") is String or given.get("option_id") is StringName:
		list = [] if str(given["option_id"]) == "" else [str(given["option_id"])]
	elif given.has("option_ids") and not given.has("option_id"):
		list = _list(given["option_ids"])
	if list == null:
		return {"code": "invalid_answer", "message": "\"%s\" expects %s." % [label, "an option_id" if is_single else "an option_ids array"]}
	var ids: Array = list
	if ids.is_empty():
		return missing
	if is_single and ids.size() > 1:
		return {"code": "invalid_answer", "message": "\"%s\" accepts one option only." % label}
	var known := {}
	for option: Variant in Json.list_of(question, "options"):
		known[Json.text_of(_map(option), "id")] = true
	var seen := {}
	for id: String in ids:
		if not known.has(id):
			return {"code": "invalid_option", "message": "\"%s\" has no option %s." % [label, id]}
		seen[id] = true
	if seen.size() != ids.size():
		return {"code": "invalid_answer", "message": "\"%s\" lists the same option twice." % label}
	return {"type": "choice", "option_ids": ids}


## A list of texts, or null.
static func _list(value: Variant) -> Variant:
	if value is PackedStringArray:
		var packed: PackedStringArray = value
		return Array(packed)
	if not value is Array:
		return null
	var list: Array = value
	return list if list.all(func(one: Variant) -> bool: return one is String) else null


## The answers as the server reads them. The keys of the outer dictionary are IDs, and stay.
static func to_wire(answers: Dictionary) -> Dictionary:
	var wire := {}
	for id: Variant in answers:
		var given: Dictionary = answers[id]
		var one := {}
		for name: String in WIRE:
			if given.has(name):
				one[WIRE[name]] = given[name]
		wire[str(id)] = one
	return wire
