extends "res://tests/test_case.gd"
## The demo's scenes (GD-090): each opens, is gone through with the keyboard alone and with a gamepad alone, with focus always
## visible and never lost, and at twice the text size nothing is cut or out of reach.

const Inlet_ := preload("res://addons/inlet/inlet.gd")
const FakeFeedback := preload("res://tests/fake_feedback.gd")
const SCREENS: PackedStringArray = ["Connect", "Consent", "Form", "Support", "Config", "Errors", "Sent"]
## The same, and the second page of the form, which has the text box and the picture.
const WALKED: PackedStringArray = ["Connect", "Consent", "Form", "Form page 2", "Support", "Config", "Errors", "Sent"]
const SIZE := Vector2i(720, 900)
const PAD: Array[JoyButton] = [JOY_BUTTON_DPAD_UP, JOY_BUTTON_DPAD_DOWN, JOY_BUTTON_DPAD_LEFT, JOY_BUTTON_DPAD_RIGHT]

var main: Control
var game: Inlet_
var server := FakeFeedback.new()
var _was_size: Vector2i


func before() -> void:
	_was_size = tree.root.size
	tree.root.size = SIZE
	main = (load("res://demo/main.tscn") as PackedScene).instantiate()
	tree.root.add_child(main)
	await frames(2)


func after() -> void:
	if is_instance_valid(main):
		main.queue_free()
	await frames(2)
	if game != null:
		game.free()
	tree.root.size = _was_size


func test_every_screen_of_the_demo_opens() -> void:
	for screen: String in SCREENS:
		await _show(screen)
		var shown := _screen(screen)
		check(shown.is_visible_in_tree() and shown.get_child_count() > 0, screen)
	main.queue_free()
	await frames(2)
	# A hook set by a screen would let nothing leave once that screen is freed: the demo's are an autoload's.
	for hook: Callable in [Inlet.crash.before_send, Inlet.analytics.before_send, Inlet.feedback.before_send, Inlet.support.before_send]:
		check(hook.is_valid(), "a hook of the demo outlives its screens")


func test_the_keyboard_alone_goes_through_each_screen() -> void:
	await _fill()
	for screen: String in WALKED:
		await _show(screen)
		_tab_of(screen).grab_focus()
		var wanted := _focusable()
		var met := {}
		for _i: int in wanted.size() * 2:
			await _key(KEY_TAB)
			var at := _focus("%s, after Tab" % screen)
			if at == null:
				break
			met[at] = true
		for one: Control in wanted:
			check(met.has(one), "%s: Tab never comes to %s" % [screen, _named(one)])


func test_a_gamepad_alone_goes_through_each_screen() -> void:
	await _fill()
	for screen: String in WALKED:
		await _show(screen)
		var found: Array[Control] = [_tab_of(screen)]
		var at := 0
		while at < found.size():
			var from := found[at]
			at += 1
			var is_left := false
			for button: JoyButton in PAD:
				from.grab_focus()
				await frames(1)
				await _pad(button)
				var to := _focus("%s, the pad from %s" % [screen, _named(from)])
				if to == null:
					continue
				is_left = is_left or to != from
				if not found.has(to):
					found.append(to)
			check(is_left, "%s: the pad cannot leave %s" % [screen, _named(from)])
		for one: Control in _focusable():
			check(found.has(one), "%s: the pad never comes to %s" % [screen, _named(one)])


## The buttons that hide themselves, and the lists that are drawn again.
func test_focus_is_never_lost() -> void:
	await _fill()
	await _show("Form")
	var form := _screen("Form")
	var open: Button = form.get_node("%Open")
	var choices: Array[Node] = form.get_node("%Questions").find_children("*", "CheckBox", true, false)
	await _press(choices[0] as Control, "a choice")
	await _press(form.get_node("%Next") as Control, "Next, which hides itself on the last page")
	await _press(form.get_node("%Back") as Control, "Back, which is off on the first page")
	await _press(form.get_node("%Next") as Control, "Next again")
	await _press(form.get_node("%Send") as Control, "Send, after which the steps are gone")
	await until(func() -> bool: return open.visible)
	await frames(3)
	_focus("once the form is sent")

	await _show("Support")
	var support := _screen("Support")
	for list: String in ["Conversations", "Entries"]:
		var buttons: Array[Node] = support.get_node("%" + list).find_children("*", "Button", true, false)
		check(not buttons.is_empty(), "%s has buttons" % list)
		if buttons.is_empty():
			continue
		(buttons[0] as Control).grab_focus()
		support.call("_on_inbox", _inbox(2))
		support.call("_on_changed", _talk())
		await frames(3)
		_focus("%s drawn again" % list)
	var yes: Button = support.get_node("%Helped")
	yes.grab_focus()
	var rated := _talk()
	rated["can_rate"] = false
	support.call("_on_changed", rated)
	await frames(3)
	_focus("the question of whether it was solved gone")


func test_at_twice_the_text_size_nothing_is_cut_or_out_of_reach() -> void:
	await _fill()
	var larger: Button = main.get_node("%Size")
	larger.button_pressed = true
	var scroll: ScrollContainer = main.get_node("%Scroll")
	for screen: String in WALKED:
		await _show(screen)
		var all := _visible(main)
		for one: Control in all:
			var box := one.get_global_rect()
			check(box.position.x >= -1.0 and box.end.x <= SIZE.x + 1.0, "%s: %s is out of the width: %s" % [screen, _named(one), box])
			if one is Label:
				var label: Label = one
				check(label.get_visible_line_count() >= label.get_line_count(), "%s: %s is cut" % [screen, _named(one)])
			var least := one.get_combined_minimum_size()
			check(one.size.x + 1.0 >= least.x and one.size.y + 1.0 >= least.y, "%s: %s is smaller than what it holds" % [screen, _named(one)])
		# PageDown and PageUp, or the pad's shoulders, reach what no control with focus is near.
		_tab_of(screen).grab_focus()
		for _i: int in 30:
			await _pad(JOY_BUTTON_RIGHT_SHOULDER)
		var bar := scroll.get_v_scroll_bar()
		check(bar.value + bar.page >= bar.max_value - 1.0, "%s: the pad cannot reach the end: %d of %d" % [screen, bar.value + bar.page, bar.max_value])
		for _i: int in 30:
			await _key(KEY_PAGEUP)
		check(bar.value <= 1.0, "%s: PageUp cannot reach the start" % screen)
		_focus("%s, at the large size" % screen)


# --- What the screens show, with nothing to connect to ---


## A form of two pages on a server that is none, a conversation, values, lines: each screen holds what it can.
func _fill() -> void:
	game = Inlet_.new()
	check(game.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "version": "1.0.0"}), "setup")
	game._core.requests = server
	check(game.feedback.init({"database_id": "fdb_123456789012"}), "init")
	tree.root.add_child(game)
	await frames(3)
	var made: Dictionary = await game.feedback.create_session()
	_screen("Form").call("show_session", made)
	var long := "a value of some length, which has to wrap onto the next line\n".repeat(30)
	(_screen("Config").get_node("%Values") as Label).text = long
	for number: int in 20:
		DemoHooks.call("_add", "Line %d" % number, {"words": long})
	var lines: ItemList = _screen("Sent").get_node("%Lines")
	lines.select(0)
	lines.item_selected.emit(0)
	await frames(2)


func _inbox(unread: int) -> Dictionary:
	var talks: Array[Dictionary] = []
	for number: int in 3:
		talks.append({"id": "cnv_%d" % number, "subject": "The third door does not open, whatever I try", "unread": unread})
	return {"conversations": talks, "unread": unread * 3, "status": "ready", "can_write": true}


func _talk() -> Dictionary:
	var entries: Array[Dictionary] = [
		{"kind": "message", "text": "The third door does not open. ".repeat(20), "status": "sent", "attachments": [{"id": "att_1", "name": "a-picture-of-the-door.webp"}]},
		{"kind": "reply", "author": "Sam", "markdown": "Try the **rusty key**. ".repeat(20), "text": "", "status": "sent", "attachments": null},
		{"kind": null, "text": "Still shut.", "status": "failed", "reason": "refused", "message_id": "m_1", "attachments": null},
	]
	return {"entries": entries, "images": [], "can_rate": true, "rating": null, "status": "ready", "conversation": null}


# --- Plumbing ---


func _screen(screen: String) -> Control:
	return main.get_node("%" + screen)


func _tab_of(screen: String) -> Button:
	return main.get_node("%Nav").get_node(screen.get_slice(" ", 0) + "Tab")


func _show(screen: String) -> void:
	if screen == "Form page 2":
		await _show("Form")
		var session: InletFeedbackSession = _screen("Form").get("session")
		session.set_answer("el_door", {"option_id": "op_a"})
		session.next()
		await frames(3)
		check(_screen("Form").find_children("*", "TextEdit", true, false).size() == 1, "page 2 is there")
		return
	main.call("show_screen", screen)
	await frames(3)
	# Leaving the screen let the conversation go.
	if screen == "Support" and game != null:
		var support := _screen(screen)
		support.set("conversation", Inlet.support.conversation("cnv_1"))
		support.call("_on_inbox", _inbox(1))
		support.call("_on_changed", _talk())
		await frames(3)


func _visible(under: Node) -> Array[Control]:
	var found: Array[Control] = []
	for one: Node in under.find_children("*", "Control", true, false):
		var control := one as Control
		# Not what a control makes for itself, such as a scroll bar.
		if control.is_visible_in_tree() and control.owner != null or control.is_visible_in_tree() and control.get_parent() is Container:
			found.append(control)
	return found


## What a player can act on, or read by coming to it.
func _focusable() -> Array[Control]:
	return _visible(main).filter(func(one: Control) -> bool: return one.focus_mode == Control.FOCUS_ALL and not (one is BaseButton and (one as BaseButton).disabled))


func _focus(when: String) -> Control:
	var at := tree.root.gui_get_focus_owner()
	check(at != null, "%s: the focus is lost" % when)
	if at == null:
		return null
	var scroll: ScrollContainer = main.get_node("%Scroll")
	var where := scroll.get_global_rect() if scroll.is_ancestor_of(at) else Rect2(Vector2.ZERO, SIZE)
	check(at.is_visible_in_tree() and where.intersects(at.get_global_rect()), "%s: %s has the focus, out of sight" % [when, _named(at)])
	return at


func _press(button: Control, what: String) -> void:
	button.grab_focus()
	await frames(2)
	await _key(KEY_ENTER)
	await frames(4)
	_focus(what)


func _key(code: Key) -> void:
	for is_down: bool in [true, false]:
		var event := InputEventKey.new()
		event.keycode = code
		event.physical_keycode = code
		event.pressed = is_down
		tree.root.push_input(event)
	await frames(1)


func _pad(button: JoyButton) -> void:
	for is_down: bool in [true, false]:
		var event := InputEventJoypadButton.new()
		event.button_index = button
		event.pressed = is_down
		tree.root.push_input(event)
	await frames(1)


func _named(one: Control) -> String:
	var words: Variant = one.get("text")
	return "%s \"%s\"" % [one.get_class(), str(words).left(40)] if words != null else "%s %s" % [one.get_class(), one.name]
