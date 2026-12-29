extends "res://tests/test_case.gd"
## The support module against a real Inlet. The team answers with the secret key, which the seed lets do so.

const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Text := preload("res://addons/inlet/core/text.gd")
const FOLDER := "user://inlet-editor/"

var url := OS.get_environment("INLET_TEST_URL")
var database := OS.get_environment("INLET_TEST_SUPPORT")
var inlet: Inlet
var support: InletSupport
var games: Array[Inlet] = []
var team: Inlet.Core.Requests
var reasons: PackedStringArray = []


func before() -> void:
	clean()


func after() -> void:
	team.close()
	await frames(2)
	for game: Inlet in games:
		game.free()
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


func _nothing(_any: Variant = null) -> void:
	pass


## Another run of the game, once the one before has left.
func start(options: Dictionary = {}) -> void:
	if inlet != null:
		tree.root.remove_child(inlet)
	inlet = Inlet.new()
	games.append(inlet)
	support = inlet.support
	support._is_minimised = func() -> bool: return false
	support.failed.connect(func(reason: String, _detail: Variant) -> void: reasons.append(reason))
	check(inlet.setup({"base_url": url, "publishable_key": OS.get_environment("INLET_TEST_PUBLISHABLE"), "version": "1.0.0"}), "setup")
	check(support.init({"database_id": database}.merged(options)), "init")
	tree.root.add_child(inlet)
	if team == null:
		var node := Node.new()
		inlet.add_child(node)
		team = Inlet.Core.Requests.new(tree.root, url, OS.get_environment("INLET_TEST_SECRET"))
	await frames(3)


func ask(method: HTTPClient.Method, path: String, body: Variant = null) -> Dictionary:
	var answer := await team.send(method, "/v1" + path, {}, PackedByteArray() if body == null else Json.write(body).to_utf8_buffer(), 15.0)
	var status: int = answer["status"]
	check(status >= 200 and status < 300, "%s answered %s" % [path, answer["body"]])
	return answer["body"] if answer["body"] is Dictionary else {}


func reply(one: InletConversation, markdown: String, then: String = "wait", files: Array = []) -> void:
	var read := await ask(HTTPClient.METHOD_GET, "/support-databases/%s/conversations/%s" % [database, one._at])
	var last := 0
	for entry: Dictionary in Json.list_of(read, "entries"):
		last = maxi(last, Json.whole_of(entry, "position"))
	await ask(HTTPClient.METHOD_POST, "/support-databases/%s/conversations/%s/replies" % [database, one._at], {"markdown": markdown, "lastSeen": last, "then": then, "attachmentIds": files})


func token() -> String:
	var user := inlet._core.identity.current_user_id()
	var made := await ask(HTTPClient.METHOD_POST, "/projects/%s/user-tokens" % OS.get_environment("INLET_TEST_PROJECT"), {"userId": user})
	return Json.text_of(made, "token")


func listed() -> Array[Dictionary]:
	return support.get_snapshot()["conversations"]


static func entry(one: InletConversation, at: int) -> Dictionary:
	var entries: Array = one.get_snapshot()["entries"]
	return entries[at] if at < entries.size() else {}


func sent(one: InletConversation, count: int) -> bool:
	return await until(func() -> bool:
		var entries: Array[Dictionary] = one.get_snapshot()["entries"]
		return entries.size() >= count and entries.all(func(each: Dictionary) -> bool: return each["status"] == "sent"), 30.0)


func test_a_player_writes_is_answered_reads_and_rates() -> void:
	await start({"attributes": {"plan": "pro"}})
	var one := support.open_conversation("The door stays shut 😀", {"subject": "Third level", "email": "player@example.com", "name": "Zoé"})
	one.send("It worked yesterday.")
	one.changed.connect(_nothing)
	support.changed.connect(_nothing)
	check(await sent(one, 2), str(one.get_snapshot()))
	await reply(one, "Try the **[key](https://example.com/key)**, not `[img]`.", "solve")
	check(await until(func() -> bool: return entry(one, 2).has("author"), 40.0), "answered")
	var answer := entry(one, 2)
	check_equal([answer["kind"], answer["author"]], ["reply", "Sam"])
	check_equal(InletText.to_bbcode(str(answer["markdown"])), "Try the [b][url=https://example.com/key]key[/url][/b], not [code][lb]img[rb][/code].")
	check_equal(support.get_snapshot()["unread"], 1)
	one.mark_read()
	check(await until(func() -> bool: return support._held[one._at].read_to == -1, 10.0), "said")
	check_equal(one.get_snapshot()["can_rate"], true)
	check_equal(await one.rate("no", "Still shut."), {"ok": true})
	check_equal(one.get_snapshot()["conversation"]["state"], "open")
	check_equal(one.get_snapshot()["rating"], {"answer": "no", "comment": "Still shut."})
	var seen := await ask(HTTPClient.METHOD_GET, "/support-databases/%s/conversations/%s" % [database, one._at])
	check(Json.write(seen).contains('"plan":"pro"') and Json.write(seen).contains("inlet-godot"), "context")
	check_equal(reasons, PackedStringArray())
	# The next run of the game finds it by the secret of the device.
	await start()
	support.changed.connect(_nothing)
	check(await until(func() -> bool: return listed().size() == 1, 10.0), "found")


func test_a_conversation_written_before_signing_in_is_found_after_on_another_device() -> void:
	await start()
	var one := support.open_conversation("Before")
	check(await sent(one, 1), "sent")
	support.get_user_token = token
	var user := "player-" + Text.uuid_v4()
	inlet.set_user_id(user)
	one.send("After")
	check(await sent(one, 1), "sent as the user")
	check(await until(func() -> bool: return inlet._core.store.keys("support-participant").is_empty() and entry(one, -1).get("text") == "After", 15.0), "claimed")
	inlet.reset()
	check_equal(support.get_snapshot()["conversations"], [])
	clean()
	await start({"get_user_token": token})
	support.changed.connect(_nothing)
	inlet.set_user_id(user)
	check(await until(func() -> bool: return listed().size() == 1, 10.0), "found again")
	var found := listed()[0]
	check_equal(found["subject"], "Before")
	var again := support.conversation(str(found["id"]))
	again.changed.connect(_nothing)
	check(await sent(again, 2), "both")
	# Blocked by the team: told so, and still reading.
	await ask(HTTPClient.METHOD_POST, "/support-databases/%s/blocks" % database, {"kind": "user", "value": user})
	again.send("Hello?")
	check(await until(func() -> bool: return entry(again, 2).get("reason") == "blocked", 15.0), "blocked")
	check_equal(support.get_snapshot()["can_write"], false)
	inlet.set_user_id("player-" + Text.uuid_v4())
	await support.refresh()
	check_equal(support.get_snapshot()["conversations"], [], "somebody else")


func test_a_picture_both_ways() -> void:
	await start()
	var image := Image.create_empty(640, 360, false, Image.FORMAT_RGB8)
	image.fill(Color.GREEN)
	var one := support.open_conversation("See", {"images": [image, image.save_png_to_buffer()]})
	one.changed.connect(_nothing)
	check(await sent(one, 1), str(one.get_snapshot()))
	var mine: Array = entry(one, 0)["attachments"]
	check_equal(mine.size(), 2)
	var shown := await one.load_image(str(mine[0]["id"]))
	check(shown["value"] is ImageTexture, str(shown))
	var form := Inlet.Core.Requests.multipart({}, {"name": "file", "filename": "map.png", "media_type": "image/png", "bytes": image.save_png_to_buffer()})
	var headers: Dictionary = form["headers"]
	var body: PackedByteArray = form["body"]
	var answer := await team.send(HTTPClient.METHOD_POST, "/v1/support-databases/%s/uploads" % database, headers, body, 15.0)
	var made: Dictionary = answer["body"]
	check_equal(answer["status"], 201, str(made))
	await reply(one, "And this", "wait", [made.get("id", "")])
	check(await until(func() -> bool: return entry(one, 1).has("author"), 40.0), "answered")
	var file: Dictionary = entry(one, 1)["attachments"][0]
	check_equal([file["type"], file["width"], file["height"]], ["image/webp", 640, 360])
	shown = await one.load_image(str(file["id"]))
	check(shown["value"] is ImageTexture, str(shown))
	one.add_image(image)
	check(await until(func() -> bool: return Json.list_of(one.get_snapshot(), "images").all(func(each: Dictionary) -> bool: return each["state"] == "uploaded"), 10.0), "uploaded")
	one.release()
	await frames(30)
	check_equal(reasons, PackedStringArray())


func test_an_ended_secret_and_a_message_sent_again() -> void:
	await start()
	var one := support.open_conversation("One")
	check(await sent(one, 1), "sent")
	# The same message once more, as after a lost answer.
	support._secret.forget()
	inlet._core.store.write("support-participant-" + support._ending(), {"secret": "isp_" + "a".repeat(43), "owner": ""}, true)
	one.send("Two")
	check(await until(func() -> bool: return entry(one, 0).get("text") == "Two" and entry(one, 0).get("status") == "sent", 20.0), str(one.get_snapshot()))
	check_equal(reasons, PackedStringArray(["refused"]))
