extends VBoxContainer
## Customer support: the player writes, and reads the team's answers. It listens only while it is shown: connected to
## `changed`, the SDK asks the server for news.

var conversation: InletConversation
var _ids: PackedStringArray = []
# `take_screenshot` hides this screen for a moment: it was not left.
var _is_shooting := false

@onready var state: Label = %State
@onready var conversations: HFlowContainer = %Conversations
@onready var entries: VBoxContainer = %Entries
@onready var rating: HFlowContainer = %Rating
@onready var message: LineEdit = %Message
@onready var attached: Label = %Attached


func _ready() -> void:
	(%Send as Button).pressed.connect(write)
	(%Picture as Button).pressed.connect(attach)
	(%New as Button).pressed.connect(open.bind(""))
	(%Helped as Button).pressed.connect(rate.bind("yes"))
	(%NotHelped as Button).pressed.connect(rate.bind("no"))
	message.text_submitted.connect(func(_text: String) -> void: write())
	visibility_changed.connect(_listen)


func _listen() -> void:
	if _is_shooting:
		return
	if is_visible_in_tree():
		if not Inlet.support.changed.is_connected(_on_inbox):
			Inlet.support.changed.connect(_on_inbox)
			_on_inbox(Inlet.support.get_snapshot())
	elif Inlet.support.changed.is_connected(_on_inbox):
		Inlet.support.changed.disconnect(_on_inbox)
		open("")


func _on_inbox(snapshot: Dictionary) -> void:
	state.text = "%d unread. %s" % [snapshot["unread"], snapshot["status"]]
	var list: Array = snapshot["conversations"]
	var ids: PackedStringArray = []
	for one: Dictionary in list:
		ids.append("%s|%s|%d" % [one["id"], one["subject"], one["unread"]])
	if ids == _ids:
		return
	_ids = ids
	for child: Node in conversations.get_children():
		child.queue_free()
	for one: Dictionary in list:
		var unread: int = one["unread"]
		var button := _button("%s%s" % [one["subject"], " (%d new)" % unread if unread > 0 else ""], conversations)
		button.pressed.connect(open.bind(str(one["id"])))


## Shows a conversation, or a new one when `id` is empty.
func open(id: String) -> void:
	if conversation != null:
		conversation.release()
	conversation = Inlet.support.conversation(id) if id != "" else null
	_clear(entries)
	rating.hide()
	attached.text = ""
	if conversation != null:
		conversation.changed.connect(_on_changed)
		_on_changed(conversation.get_snapshot())


func write() -> void:
	var text := message.text.strip_edges()
	if text == "":
		return
	if conversation == null:
		conversation = Inlet.support.open_conversation(text)
		conversation.changed.connect(_on_changed)
		_on_changed(conversation.get_snapshot())
	else:
		conversation.send(text)
	message.clear()


func attach() -> void:
	var focused := get_viewport().gui_get_focus_owner()
	_is_shooting = true
	var image: Image = await Inlet.take_screenshot([self])
	_is_shooting = false
	if focused != null:
		focused.grab_focus()
	if image == null:
		attached.text = "Nothing is drawn here to take a picture of."
		return
	if conversation == null:
		conversation = Inlet.support.open_conversation(message.text if message.text != "" else "A picture", {"images": [image]})
		conversation.changed.connect(_on_changed)
		_on_changed(conversation.get_snapshot())
		message.clear()
	else:
		conversation.add_image(image)


func rate(answer: String) -> void:
	var result: Dictionary = await conversation.rate(answer)
	if not result["ok"]:
		state.text = "Your answer did not arrive: %s. Try again." % result["reason"]


func _on_changed(snapshot: Dictionary) -> void:
	_clear(entries)
	var list: Array = snapshot["entries"]
	for entry: Dictionary in list:
		_show_entry(entry)
	var images: Array = snapshot["images"]
	attached.text = "" if images.is_empty() else "%d picture(s) will leave with your next message." % images.size()
	rating.visible = snapshot["can_rate"]
	conversation.mark_read()


## The words of a person in a Label, never a RichTextLabel; the team's Markdown through InletText.
func _show_entry(entry: Dictionary) -> void:
	var box := VBoxContainer.new()
	entries.add_child(box)
	var who := Label.new()
	who.modulate.a = 0.7
	who.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	who.text = str(entry.get("author", "")) if entry.get("kind") == "reply" else "You"
	var status := str(entry["status"])
	if status != "sent":
		who.text += " · " + status + (": " + str(entry["reason"]) if entry.has("reason") else "")
	box.add_child(who)
	if entry.get("kind") == "reply":
		var words := RichTextLabel.new()
		words.bbcode_enabled = true
		words.fit_content = true
		words.focus_mode = Control.FOCUS_ALL
		words.text = InletText.to_bbcode(str(entry["markdown"]))
		words.meta_clicked.connect(func(address: Variant) -> void: OS.shell_open(str(address)))
		box.add_child(words)
	else:
		var words := Label.new()
		words.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
		words.text = str(entry["text"])
		box.add_child(words)
	var attachments: Array = entry.get("attachments", [])
	for file: Dictionary in attachments:
		_button("See %s" % (file["name"] if file["name"] != "" else "the picture"), box).pressed.connect(_load.bind(str(file["id"]), box))
	if status == "failed":
		var id := str(entry["message_id"])
		_button("Discard", box).pressed.connect(func() -> void: conversation.discard(id))


func _load(id: String, box: VBoxContainer) -> void:
	var loaded: Dictionary = await conversation.load_image(id)
	# The conversation may have been drawn again meanwhile.
	if not is_instance_valid(box):
		return
	if not loaded["ok"] or not loaded["value"] is Texture2D:
		# Bytes of what is no picture are never opened by the game itself.
		state.text = "This file cannot be shown here."
		return
	var picture := TextureRect.new()
	picture.texture = loaded["value"]
	picture.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	picture.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
	picture.custom_minimum_size = Vector2(0, 240)
	box.add_child(picture)


func _button(text: String, to: Control) -> Button:
	var button := Button.new()
	button.text = text
	button.custom_minimum_size = Vector2(0, 44)
	button.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	to.add_child(button)
	return button


func _clear(box: Control) -> void:
	for child: Node in box.get_children():
		child.queue_free()
