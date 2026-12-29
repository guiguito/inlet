extends "res://tests/test_case.gd"
## The addon's README (GD-091): every `gdscript` block of it parses with the project's strict warnings and runs, with the modules
## started against servers that are none; and every setting, option, call, signal, reason and error of the code is in its tables,
## with nothing there that the code does not have.

const README := "res://addons/inlet/README.md"
const Settings := preload("res://addons/inlet/core/settings.gd")
const Autoload := preload("res://addons/inlet/inlet.gd")
const FakeServer := preload("res://tests/fake_server.gd")
const FakeFeedback := preload("res://tests/fake_feedback.gd")
const FakeSupport := preload("res://tests/fake_support.gd")
const Clock := preload("res://addons/inlet/core/clock.gd")
const FOLDER := "user://inlet-editor/"
const MODULES: PackedStringArray = ["crash", "analytics", "config", "feedback", "support"]
const DATABASES := {
	"crash": "cdb_123456789012", "analytics": "adb_123456789012", "config": "cfg_123456789012",
	"feedback": "fdb_123456789012", "support": "sup_123456789012",
}
## Public in the code for another part of the addon, not for a game.
const INTERNAL: PackedStringArray = ["is_watching", "record_experiments"]


## One server for the three fakes.
class Router:
	extends "res://addons/inlet/core/requests.gd"
	var server: FakeServer = FakeServer.new()
	var feedback: FakeFeedback = FakeFeedback.new()
	var support: FakeSupport = FakeSupport.new(Clock.new())

	func _init() -> void:
		super(null, "https://inlet.example.com", "ipk_x")
		server.capabilities = ["crash", "analytics", "config", "feedback", "support"]
		server.config = {"version": 1, "etag": "e1", "values": {"boss_health": 300, "greeting": "Hi"}, "experiments": {}, "live": []}

	func send(method: HTTPClient.Method, path: String, headers: Dictionary, body: PackedByteArray, seconds: float) -> Dictionary:
		if path.contains("/feedback-databases/"):
			return await feedback.send(method, path, headers, body, seconds)
		if path.contains("/support-databases/"):
			return await support.send(method, path, headers, body, seconds)
		return await server.send(method, path, headers, body, seconds)


func _readme() -> PackedStringArray:
	return FileAccess.get_file_as_string(README).split("\n")


## The `gdscript` blocks, each with the line it begins at.
func _blocks() -> Array[Array]:
	var found: Array[Array] = []
	var lines := _readme()
	var from := -1
	var block: PackedStringArray = []
	for at: int in lines.size():
		if from < 0:
			if lines[at] == "```gdscript":
				from = at + 2
				block = []
		elif lines[at] == "```":
			found.append([from, "\n".join(block)])
			from = -1
		else:
			block.append(lines[at])
	return found


## The names of the first column of every table, by the heading above it.
func _tables() -> Dictionary:
	var found := {}
	var heading := ""
	var is_code := false
	var is_in_a_table := false
	var name := RegEx.create_from_string("`([^`]+)`")
	for line: String in _readme():
		if line.begins_with("```"):
			is_code = not is_code
		if is_code:
			continue
		if line.begins_with("#"):
			heading = line.lstrip("#").strip_edges()
		if not line.begins_with("|"):
			is_in_a_table = false
			continue
		# The first row names the columns, and the second is dashes.
		if not is_in_a_table:
			is_in_a_table = true
			continue
		var cell := line.get_slice("|", 1).strip_edges()
		if cell.begins_with("-"):
			continue
		var names: PackedStringArray = found.get(heading, PackedStringArray())
		for one: RegExMatch in name.search_all(cell):
			names.append(one.get_string(1).trim_prefix("await ").get_slice("(", 0))
		found[heading] = names
	return found


func _same(tables: Dictionary, heading: String, expected: Array) -> void:
	var said: PackedStringArray = tables.get(heading, PackedStringArray())
	for one: Variant in expected:
		check(said.has(str(one)), "the table under \"%s\" lacks %s" % [heading, one])
	for one: String in said:
		check(expected.has(one), "the table under \"%s\" names %s, which the code does not have" % [heading, one])


func _public(script: Script) -> Array:
	var found := {}
	for method: Dictionary in script.get_script_method_list():
		var name: String = method["name"]
		var flags: int = method["flags"]
		if not name.begins_with("_") and not name.begins_with("@") and not INTERNAL.has(name) and flags & METHOD_FLAG_STATIC == 0:
			found[name] = true
	return found.keys()


func _signals(script: Script) -> Array:
	var found: Array = []
	for one: Dictionary in script.get_script_signal_list():
		var name: String = one["name"]
		if not name.begins_with("_"):
			found.append(name)
	return found


func test_the_settings_are_those_of_the_code() -> void:
	var tables := _tables()
	_same(tables, "Settings", Settings.ALL.keys())
	_same(tables, "setup options", Settings.of(Settings.COMMON).keys())


## GD-009: a game run from the editor reports as any other, and a team keeps its runs apart from players' with `.debug` settings.
func test_the_readme_keeps_development_apart() -> void:
	var readme := "\n".join(_readme())
	for setting: String in ["inlet/publishable_key.debug"] + Array(MODULES).map(func(module: String) -> String: return "inlet/%s/database_id.debug" % module):
		check(readme.contains(setting), "the README does not show %s" % setting)
	for gone: String in ["send_from_editor", "sends no report", "sends nothing from the editor", "editor run sends", "send nothing |", "enabling it by editing"]:
		check(not readme.contains(gone), "the README still says: %s" % gone)
	for one: Dictionary in examples("snippets"):
		check(not str(one["in"]).contains("editor"), "a snippet still speaks of editor runs: %s" % one["name"])


func test_the_options_are_those_of_the_code() -> void:
	var tables := _tables()
	var game: Autoload = Autoload.new()
	for module: String in MODULES:
		var made: RefCounted = game.get(module)
		var options: Dictionary = made.call("_defaults")
		options.merge(Settings.of(StringName(module)))
		_same(tables, "%s options" % module.capitalize(), options.keys())
	game.free()
	# Those of a single call: each is read by its name in the file that takes it.
	var calls := {
		"capture_error options": ["crash/crash.gd", ["kind", "handled", "tags", "context", "fingerprint"]],
		"dedupe options": ["crash/crash.gd", ["per_fingerprint", "per_hour"]],
		"track options": ["analytics/analytics.gd", ["category", "params", "timestamp", "attribution", "experiments"]],
		"standard_events": ["analytics/analytics.gd", ["app_installed", "app_updated", "app_started", "session_crashed"]],
		"create_session options": ["feedback/feedback.gd", ["form_version", "client_context", "retain_screenshot_bytes"]],
		"open_conversation options": ["support/support.gd", ["images", "subject", "email", "name"]],
	}
	for heading: String in calls:
		var source := FileAccess.get_file_as_string("res://addons/inlet/" + str(calls[heading][0]))
		var names: Array = calls[heading][1]
		for one: String in names:
			check(source.contains("\"%s\"" % one), "%s is no option of the code any more" % one)
		_same(tables, heading, names)


func test_the_calls_and_signals_are_those_of_the_code() -> void:
	var tables := _tables()
	var scripts := {
		"Autoload": Autoload, "Crash": InletCrash, "Analytics": InletAnalytics, "Config": InletConfig, "Feedback": InletFeedback,
		"Session": InletFeedbackSession, "Support": InletSupport, "Conversation": InletConversation,
	}
	for part: String in scripts:
		var script: Script = scripts[part]
		_same(tables, "%s calls" % part, _public(script))
		_same(tables, "%s signals" % part, _signals(script))


## The strings that `patterns` take from these files.
func _literals(files: PackedStringArray, patterns: PackedStringArray) -> Array:
	var found := {}
	for file: String in files:
		var source := FileAccess.get_file_as_string("res://addons/inlet/" + file)
		for pattern: String in patterns:
			for one: RegExMatch in RegEx.create_from_string(pattern).search_all(source):
				found[one.get_string(1)] = true
	return found.keys()


func test_the_reasons_and_errors_are_those_of_the_code() -> void:
	var tables := _tables()
	_same(tables, "Crash reasons", _literals(["crash/crash.gd"], [
		"_drop\\([^\\n]*?, \"([a-z][A-Za-z-]+)\"", "\\{\"drop\": \"([a-z-]+)\"",
	]))
	_same(tables, "Analytics reasons", _literals(["analytics/analytics.gd"], [
		"_drop(?:ped_all)?\\([^\\n]*?, \"([a-z][A-Za-z-]+)\"", "else \"([a-z-]+)\", detail\\)",
	]))
	_same(tables, "Config reasons", _literals(["config/config.gd", "core/requests.gd"], [
		"_fail\\(\"([a-z-]+)\"", "_fail\\([^\\n]*?else \"([a-z-]+)\"", "_nothing\\(\"([a-z]+)\"",
	]))
	_same(tables, "Feedback errors", _literals(["feedback/feedback.gd", "feedback/feedback_session.gd", "feedback/answer_rules.gd"], [
		"_fail(?:ure)?\\(\"([a-z_]+)\"", "\"code\": \"([a-z_]+)\"", "\"error\": \"([a-z_]+)\"", "== \"(intent_expired)\"",
	]))
	_same(tables, "Support reasons", _literals(["support/support.gd", "support/conversation.gd", "core/requests.gd"], [
		"Answer\\.no\\(\"([a-z-]+)\"", "Answer\\.no\\(\"[a-z]+\" if [^\\n]*?else \"([a-z-]+)\" if [^\\n]*?else \"[a-z-]+\"",
		"Answer\\.no\\(\"[a-z]+\" if [^\\n]*?else \"[a-z-]+\" if [^\\n]*?else \"([a-z-]+)\"", "_nothing\\(\"([a-z]+)\"",
	]))
	_same(tables, "Message reasons", ["refused", "blocked", "not-found", "images-lost"])
	check(FileAccess.get_file_as_string("res://addons/inlet/support/support.gd").contains("return \"images-lost\""), "images-lost")


## What pasting a block, or a snippet, must not do: say yes for the player, or set a hook from a node that may be freed.
func test_blocks_wait_for_the_player_and_set_hooks_from_an_autoload() -> void:
	var all: Array[String] = []
	for one: Array in _blocks():
		all.append(str(one[1]))
	for one: Dictionary in examples("snippets"):
		all.append(str(one["in"]))
	var hook := RegEx.create_from_string("\\.(?:before_send|get_user_token|redaction) = [a-z_]+\\b(?!\\.)")
	for block: String in all:
		if block.contains("analytics.set_enabled(true)"):
			check(block.contains("func on_consent()") and block.contains("set_installation_id_enabled(true)") and not block.contains("func _ready"), "consent is the player's, for analytics and config:\n" + block)
		if hook.search(block) != null:
			check(block.contains("autoload"), "a hook is set in an autoload:\n" + block)


## The keys a project reads of an entry are those of the table that says them.
func test_the_table_of_entries_has_every_key() -> void:
	var table: PackedStringArray = _tables().get("Conversation entries", PackedStringArray())
	var entry := InletSupport.entry_of({"id": "ent_1", "position": 1})
	for key: Variant in entry:
		check(table.has(str(key)), "the table of entries lacks %s" % key)
	for key: String in ["reason", "images"]:
		check(table.has(key), "the table of entries lacks %s" % key)


## Also the snippets of the Integrate places of Inlet's interface (GD-093), as `npm run godot:examples` wrote them from apps/web.
## One test for both, since the autoload begins once in a process.
func test_every_gdscript_block_and_snippet_parses_and_runs() -> void:
	var blocks := _blocks()
	check(blocks.size() > 10, "the blocks of the README are found")
	var router := Router.new()
	_start(router)
	await frames(3)
	for one: Array in blocks:
		var line: int = one[0]
		var block: String = one[1]
		await _run(block, "README.md line %d" % line)
		await frames(2)
	var setting := RegEx.create_from_string("(?m)^#   ([a-z_/]+)  ")
	for one: Dictionary in examples("snippets"):
		var code: String = one["in"]
		var named: Array[RegExMatch] = setting.search_all(code)
		check(named.size() >= 3 or code.begins_with("# An autoload"), "%s says its settings" % one["name"])
		for found: RegExMatch in named:
			check(Settings.ALL.has(found.get_string(1)), "%s names the setting %s" % [one["name"], found.get_string(1)])
		await _run(code, str(one["name"]))
		await frames(2)
	await _identity_off(router)
	await _stop()


## What the README says leaves with `identity` off, for each module that has it, in the request itself.
func _identity_off(router: Router) -> void:
	for module: String in ["crash", "feedback", "support"]:
		var made: RefCounted = Inlet.get(module)
		made.call("close")
		var options := {"database_id": DATABASES[module], "identity": false}
		if module == "crash":
			options["dedupe"] = false
		var is_started: bool = made.call("init", options)
		check(is_started, module)
	Inlet.crash.before_send = Callable()
	Inlet.support.get_user_token = Callable()
	Inlet.support.before_send = Callable()
	Inlet.feedback.before_send = Callable()
	Inlet.set_user_id("player-42")
	router.server.asked.clear()
	router.feedback.asked.clear()
	router.support.asked.clear()
	Inlet.crash.capture_message("identity off")
	var made: Dictionary = await Inlet.feedback.create_session()
	var session: InletFeedbackSession = made["value"]
	session.set_answer("el_door", {"option_id": "op_a"})
	await session.submit()
	Inlet.support.open_conversation("identity off")
	await Inlet.flush(5.0)
	var report := {}
	for one: Dictionary in router.server.asked:
		if str(one["path"]).contains("/crash-databases/"):
			var body: Dictionary = one["body"]
			var reports: Array = body.get("reports", [body])
			for sent: Dictionary in reports:
				var exception: Dictionary = sent.get("exception", {})
				if sent.get("kind") == "message" and str(exception.get("message")).contains("<redacted>") and sent.get("user") != null:
					report = sent
	var user: Dictionary = report.get("user", {})
	check_equal(user, {"id": "player-42"}, "crash sends the user ID with identity off")
	check(not report.has("sessionId") and not report.has("installationId"), "crash sends no other ID: %s" % report)
	var bodies: Array = []
	for one: Dictionary in router.feedback.asked:
		if str(one["path"]).ends_with("/submit"):
			bodies.append(one["body"])
	for one: Dictionary in router.support.asked:
		# Not those the blocks above wrote, which may still be leaving.
		var said: Dictionary = one["body"] if one["body"] is Dictionary else {}
		if said.get("text") == "identity off":
			bodies.append(one["body"])
	check(bodies.size() == 2, "a submission and a message left: %d" % bodies.size())
	for body: Dictionary in bodies:
		for key: String in ["userId", "sessionId", "installationId"]:
			check(not body.has(key), "%s left with identity off: %s" % [key, body])


func _run(block: String, where: String) -> void:
	var source := block
	var declares := RegEx.create_from_string("(?m)^(?:func |signal |var |const |@|extends )")
	if declares.search(block) == null:
		source = "func run() -> void:\n\t" + block.replace("\n", "\n\t")
	if RegEx.create_from_string("(?m)^extends ").search(source) == null:
		source = "extends Node\n\n" + source
	var script := GDScript.new()
	script.source_code = source
	var is_read := script.reload() == OK
	check(is_read, "%s does not parse" % where)
	if not is_read:
		return
	var node: Node = script.new()
	# What a scene would hold: `@onready var words: LineEdit = $Words`.
	for child: RegExMatch in RegEx.create_from_string("(?m)^@onready var \\w+: (\\w+) = \\$(\\w+)").search_all(source):
		var made: Node = ClassDB.instantiate(child.get_string(1))
		made.name = child.get_string(2)
		node.add_child(made)
	tree.root.add_child(node)
	for method: Dictionary in script.get_script_method_list():
		var name: String = method["name"]
		var arguments: Array = method["args"]
		var defaults: Array = method["default_args"]
		if not name.begins_with("_") and not name.begins_with("@") and arguments.size() == defaults.size():
			@warning_ignore("redundant_await")
			await node.call(name)
	node.queue_free()


func _start(router: Router) -> void:
	check(Inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "version": "1.0.0"}), "setup")
	Inlet._core.requests = router
	Inlet._core.health = Autoload.Core.Health.new(Inlet._core.clock, router)
	for module: String in MODULES:
		var made: RefCounted = Inlet.get(module)
		var is_started: bool = made.call("init", {"database_id": DATABASES[module]})
		check(is_started, module)


## The autoload is left as one that no test started.
func _stop() -> void:
	Inlet.crash.before_send = Callable()
	Inlet.crash.redaction = InletRedaction.by_shape
	Inlet.analytics.before_send = Callable()
	Inlet.feedback.before_send = Callable()
	Inlet.support.before_send = Callable()
	Inlet.support.get_user_token = Callable()
	Inlet.set_user_id(null)
	for module: String in MODULES:
		var made: RefCounted = Inlet.get(module)
		made.call("close")
	await frames(3)
	Inlet._core.runs.leave()
	Inlet._core.requests = null
	Inlet._is_running = false
	if Inlet.get_window().window_input.is_connected(Inlet._played):
		Inlet.get_window().window_input.disconnect(Inlet._played)
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)
