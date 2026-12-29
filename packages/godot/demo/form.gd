extends VBoxContainer
## The form of your feedback database, with every kind of element it may hold. The session keeps the answers; this scene draws
## the snapshot it gives. Rebuilt only when the page changes, so that a keyboard or a gamepad keeps its place.

var session: InletFeedbackSession
var _drawn_page := -1
var _had_focus := false
var _errors: Dictionary[String, Label] = {}
var _pictures: Dictionary[String, VBoxContainer] = {}
## What each attachment looks like: the player sees what will be sent.
var _previews: Dictionary[String, ImageTexture] = {}

@onready var open: Button = %Open
@onready var questions: VBoxContainer = %Questions
@onready var state: Label = %State
@onready var steps: HFlowContainer = %Steps
@onready var back: Button = %Back
@onready var next: Button = %Next
@onready var send: Button = %Send


func _ready() -> void:
	steps.hide()
	open.pressed.connect(open_form)
	back.pressed.connect(func() -> void: session.back())
	next.pressed.connect(func() -> void: session.next())
	send.pressed.connect(_submit)


## A button that hid itself, or a list that was drawn again, took the focus with it: it goes to the first control of this screen.
func _process(_delta: float) -> void:
	var at := get_viewport().gui_get_focus_owner()
	if at != null:
		_had_focus = is_ancestor_of(at)
	elif _had_focus and is_visible_in_tree():
		var first := find_next_valid_focus()
		if first != null:
			first.grab_focus()


func open_form() -> void:
	open.disabled = true
	state.text = "Reading the form…"
	show_session(await Inlet.feedback.create_session())


## What `create_session` gave.
func show_session(made: Dictionary) -> void:
	open.disabled = false
	if not made["ok"]:
		var error: Dictionary = made["error"]
		state.text = "No form: %s. %s" % [error["code"], error["message"]]
		return
	session = made["value"]
	session.changed.connect(_on_changed)
	_drawn_page = -1
	open.hide()
	steps.show()
	_on_changed(session.get_snapshot())


func _on_changed(snapshot: Dictionary) -> void:
	var page: int = snapshot["page_index"]
	if page != _drawn_page:
		_draw_page(snapshot)
		_drawn_page = page
	var validation: Dictionary = snapshot["validation"]
	for id: String in _errors:
		var wrong: Dictionary = validation.get(id, {})
		_errors[id].text = str(wrong.get("message", ""))
		_errors[id].visible = not wrong.is_empty()
	_draw_pictures(snapshot)
	back.disabled = snapshot["is_first_page"]
	next.visible = not snapshot["is_last_page"]
	send.visible = snapshot["is_last_page"]
	var status: String = snapshot["status"]
	send.disabled = status in ["uploading", "submitting", "submitted"]
	state.text = "" if status == "editing" else "Page %d of %d: %s." % [page + 1, snapshot["page_count"], status]
	if status == "submitted":
		state.text = "Thank you. It is with the team."
		steps.hide()
		open.show()
		open.text = "Answer again"
	elif snapshot["error"] != null:
		var error: Dictionary = snapshot["error"]
		state.text = "%s: %s" % [error["code"], error["message"]]


func _submit() -> void:
	var outcome: Dictionary = await session.submit()
	if outcome["status"] == "pending":
		state.text = "Queued: it leaves when the network is back."


func _draw_page(snapshot: Dictionary) -> void:
	for child: Node in questions.get_children():
		child.queue_free()
	_errors.clear()
	_pictures.clear()
	var page: Dictionary = snapshot["page"]
	var answers: Dictionary = snapshot["answers"]
	var elements: Array = page["elements"]
	for element: Dictionary in elements:
		var id: String = element["id"]
		match str(element["type"]):
			"title":
				_label(str(element["text"]), questions).theme_type_variation = &"HeaderLarge"
			"subtitle":
				_label(str(element["text"]), questions).theme_type_variation = &"HeaderMedium"
			"body_text":
				_label(str(element["text"]), questions)
			var kind:
				var required: bool = element.get("required", false)
				_label(str(element["label"]) + (" *" if required else ""), questions)
				if element.has("helper_text"):
					_label(str(element["helper_text"]), questions).modulate.a = 0.7
				var answer: Dictionary = answers.get(id, {})
				match kind:
					"choice":
						_add_choice(element, answer)
					"text":
						_add_text(element, answer)
					"email":
						_add_line(element, answer).virtual_keyboard_type = LineEdit.KEYBOARD_TYPE_EMAIL_ADDRESS
					"screenshot":
						_add_screenshot(element)
				var error := _label("", questions)
				error.modulate = Color(1.0, 0.45, 0.45)
				error.hide()
				_errors[id] = error


func _label(text: String, to: Control) -> Label:
	var label := Label.new()
	label.text = text
	label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	to.add_child(label)
	return label


func _button(text: String, to: Control) -> Button:
	var button := Button.new()
	button.text = text
	button.custom_minimum_size = Vector2(0, 44)
	button.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	to.add_child(button)
	return button


func _add_choice(element: Dictionary, answer: Dictionary) -> void:
	var id: String = element["id"]
	var is_single: bool = element["selection"] == "single"
	var box: BoxContainer = HBoxContainer.new() if element["orientation"] == "horizontal" else VBoxContainer.new()
	questions.add_child(box)
	var group := ButtonGroup.new()
	group.allow_unpress = true
	var chosen: Array = answer.get("option_ids", [answer.get("option_id", "")])
	var options: Array = element["options"]
	for option: Dictionary in options:
		var check := CheckBox.new()
		check.custom_minimum_size = Vector2(0, 44)
		check.text = ("%s %s" % [option.get("emoji", ""), option["label"]]).strip_edges()
		check.button_pressed = chosen.has(option["id"])
		if is_single:
			check.button_group = group
		check.set_meta(&"option", option["id"])
		check.toggled.connect(_on_choice.bind(id, is_single, box))
		box.add_child(check)


func _on_choice(_is_on: bool, id: String, is_single: bool, box: BoxContainer) -> void:
	var chosen: Array[String] = []
	for check: CheckBox in box.get_children():
		if check.button_pressed:
			chosen.append(str(check.get_meta(&"option")))
	if chosen.is_empty():
		session.set_answer(id, null)
	else:
		session.set_answer(id, {"option_id": chosen[0]} if is_single else {"option_ids": chosen})


func _add_line(element: Dictionary, answer: Dictionary) -> LineEdit:
	var id: String = element["id"]
	var line := LineEdit.new()
	line.custom_minimum_size = Vector2(0, 44)
	line.placeholder_text = str(element.get("placeholder", ""))
	line.text = str(answer.get("value", ""))
	line.text_changed.connect(func(text: String) -> void: session.set_answer(id, {"value": text} if text != "" else null))
	questions.add_child(line)
	return line


func _add_text(element: Dictionary, answer: Dictionary) -> void:
	if element["multiline"] != true:
		_add_line(element, answer).max_length = element["max_length"]
		return
	var id: String = element["id"]
	var words := TextEdit.new()
	words.custom_minimum_size = Vector2(0, 120)
	words.wrap_mode = TextEdit.LINE_WRAPPING_BOUNDARY
	words.placeholder_text = str(element.get("placeholder", ""))
	words.text = str(answer.get("value", ""))
	words.text_changed.connect(func() -> void: session.set_answer(id, {"value": words.text} if words.text != "" else null))
	words.gui_input.connect(_leave_the_text.bind(words))
	questions.add_child(words)


## Tab and the pad's up and down would stay in a text field for ever: they go to the control before or after.
func _leave_the_text(event: InputEvent, words: TextEdit) -> void:
	var to: Control = null
	if event.is_action_pressed(&"ui_focus_next") or (event is InputEventJoypadButton and event.is_action_pressed(&"ui_down")):
		to = words.find_next_valid_focus()
	elif event.is_action_pressed(&"ui_focus_prev") or (event is InputEventJoypadButton and event.is_action_pressed(&"ui_up")):
		to = words.find_prev_valid_focus()
	if to != null:
		words.accept_event()
		to.grab_focus()


func _add_screenshot(element: Dictionary) -> void:
	var id: String = element["id"]
	var box := VBoxContainer.new()
	questions.add_child(box)
	_pictures[id] = box
	_button("Add a picture of what is behind this form", questions).pressed.connect(_take.bind(id))


## The player sees the picture here before it is sent. This scene is hidden for the shot, and shown again by the SDK.
func _take(id: String) -> void:
	var focused := get_viewport().gui_get_focus_owner()
	var image: Image = await Inlet.take_screenshot([self])
	if focused != null:
		focused.grab_focus()
	if image == null:
		state.text = "Nothing is drawn here to take a picture of."
		return
	state.text = "Preparing the picture…"
	var added: Dictionary = await session.add_screenshot(id, image)
	if not added["ok"]:
		state.text = str(added["error"])
		return
	var attachment: Dictionary = added["value"]
	_previews[attachment["attachment_id"]] = ImageTexture.create_from_image(image)
	state.text = ""
	_draw_pictures(session.get_snapshot())


func _draw_pictures(snapshot: Dictionary) -> void:
	var shots: Dictionary = snapshot["screenshots"]
	for id: String in _pictures:
		var box := _pictures[id]
		var shot: Dictionary = shots[id]
		for child: Node in box.get_children():
			child.queue_free()
		var uploads: Array = shot["uploads"]
		for upload: Dictionary in uploads:
			_label("Uploading %s…" % upload.get("filename", "a picture"), box)
		var attachments: Array = shot["attachments"]
		for attachment: Dictionary in attachments:
			var attachment_id: String = attachment["attachment_id"]
			var line := HBoxContainer.new()
			box.add_child(line)
			_label("Picture %d×%d" % [attachment.get("width", 0), attachment.get("height", 0)], line).size_flags_horizontal = Control.SIZE_EXPAND_FILL
			_button("Remove", line).pressed.connect(func() -> void: session.remove_screenshot(id, attachment_id))
			if _previews.has(attachment_id):
				var preview := TextureRect.new()
				preview.texture = _previews[attachment_id]
				preview.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
				preview.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
				preview.custom_minimum_size = Vector2(0, 240)
				box.add_child(preview)
