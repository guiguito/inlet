extends RefCounted
## What the modules stand on, made once by the autoload and given to each.

const Clock := preload("clock.gd")
const Context := preload("context.gd")
const Health := preload("health.gd")
const Identity := preload("identity.gd")
const Page := preload("page.gd")
const Quiet := preload("quiet.gd")
const Requests := preload("requests.gd")
const Runs := preload("runs.gd")
const Settings := preload("settings.gd")
const Store := preload("store.gd")
const StoreBrowser := preload("store_browser.gd")
const StoreFiles := preload("store_files.gd")

const MOST_TOLD := 100
## Of a frame. A file takes up to half of it here, and the last may go past it.
const TIDY_USEC := 1000.0

signal debug_message(message: String, detail: Variant)
## A module's `init` succeeded.
signal started(module: RefCounted)

## `{base_url, publishable_key, version, build, id, auto_start, send_from_editor, debug}`.
var common: Dictionary
var clock: Clock
var store: Store
var identity: Identity
var runs: Runs
## A phone has put the game away: no frame may come any more. The autoload hears of it before the game's own nodes, so what
## those record then is written and sent at once.
var is_put_away := false
## These three are there once `connect_to` was given an address and a key that are right, before any module starts.
var requests: Requests
var health: Health
## On the web alone, null elsewhere.
var page: Page

var _node: Node
var _told: Dictionary[String, bool] = {}
var _told_lock := Mutex.new()
var _fitting: Dictionary[Callable, bool] = {}
var _turns: Array[Callable] = []
var _is_tidying := false


func _init(node: Node, with_store: Store = null, with_clock: Clock = null) -> void:
	_node = node
	common = Settings.of(Settings.COMMON)
	clock = with_clock if with_clock != null else Clock.new()
	store = with_store if with_store != null else _store_here()
	store.said.connect(say)
	identity = Identity.new(clock, store)
	runs = Runs.new(clock, store, identity)
	store.is_behind.connect(_tidy)
	store.go_on_forgetting()


static func _store_here() -> Store:
	if OS.has_feature("web"):
		return StoreBrowser.new(str(ProjectSettings.get_setting("application/config/name", "")))
	return StoreFiles.new(StoreFiles.folder(OS.has_feature("editor")))


## What is wrong, or nothing, and then everything can start.
func connect_to(options: Dictionary) -> String:
	var wanted := common.merged(options, true)
	var wrong := Settings.wrong(wanted)
	if wrong != "":
		return wrong
	common = wanted
	common["base_url"] = str(common["base_url"]).rstrip("/")
	if str(common["base_url"]).begins_with("http://") and not is_editor_run():
		warn("the base URL is not https. What the game sends can be read on its way.")
	identity.app_version = common["version"]
	runs.release = {"version": common["version"]}
	if common["build"] != "":
		runs.release["build"] = common["build"]
	requests = Requests.new(_node, str(common["base_url"]), str(common["publishable_key"]))
	requests.warned.connect(warn)
	health = Health.new(clock, requests)
	health.said.connect(say)
	if OS.has_feature("web"):
		page = Page.new(requests)
	return ""


## GD-009: whether this is a developer's run, whose errors and events are not sent.
func is_muted() -> bool:
	return is_editor_run() and common["send_from_editor"] != true


static func is_editor_run() -> bool:
	return OS.has_feature("editor")


## What ends each key of a module, so that nothing of one database leaves for another (9.4).
func ending(database_id: String) -> String:
	return Store.ending(str(common["base_url"]), database_id)


# --- What the SDK says (GD-014) ---


## A detail, for who listens. Never a proof of Customer Support, nor what a player wrote. From another thread, it is said on the
## main one (GD-013).
func say(message: String, detail: Variant = null) -> void:
	if OS.get_thread_caller_id() != OS.get_main_thread_id():
		say.call_deferred(message, detail)
		return
	if common["debug"] == true:
		print("Inlet: ", message, "" if detail == null else " " + str(detail))
	debug_message.emit(message, detail)


## What a project should change, in the console, once.
func warn(message: String) -> void:
	if _is_new(message):
		push_warning("Inlet: " + message)


## The same where warnings are silenced: in what the game prints, once.
func say_plainly(message: String) -> void:
	if _is_new(message):
		print("Inlet: ", message)


## What keeps something from starting, once. Not `push_error`, which would be an error of the game to who captures them.
func refuse(message: String) -> void:
	if _is_new(message):
		printerr("Inlet: ", message)


## GD-008: whether a call may go on. Those of the main thread alone are refused elsewhere.
func is_on_main(call: String) -> bool:
	if OS.get_thread_caller_id() == OS.get_main_thread_id():
		return true
	warn.call_deferred("%s was called from another thread, and does nothing. Use call_deferred." % call)
	return false


## Whether a hook that the project set can no longer be called, and the console says so, once: a filter that was lost lets nothing
## through (GD-013), and nobody would know why. `so` is what comes of it. Not for one that was never set.
func is_gone(hook: Callable, name: String, so: String = "Nothing leaves") -> bool:
	if hook.is_null() or hook.is_valid():
		return false
	if hook.get_object() != null:
		warn("%s names no method of its object. %s until you set it again." % [name, so])
	else:
		warn("%s belongs to a node that was freed. %s until you set it again. Put it in an autoload." % [name, so])
	return true


## Names the options of a call that do not exist, which it leaves out, once. From any thread.
func know(call: StringName, options: Dictionary, known: PackedStringArray) -> void:
	var others: PackedStringArray = []
	for option: Variant in options:
		var name := str(option)
		if not known.has(name):
			others.append(name.left(40))
	if not others.is_empty():
		warn("%s has no option %s. It has %s." % [call, ", ".join(others.slice(0, 3)), ", ".join(known)])


## What a hook of the project gives (GD-013), or null when it broke: its object is gone, or a script failed in it, which only an
## editor run and a debug export can tell. An error within is never one of the game, or it would call the hook again. An object is
## no answer of a hook, and one that waits gives such, which the engine would let no function here pass on.
func ask(hook: Callable, with: Variant) -> Variant:
	return answer_of(hook, with).get("given")


## The same as `{given}`, and nothing at all when it broke, for who must tell a null that was meant.
func answer_of(hook: Callable, with: Variant) -> Dictionary:
	if not hook.is_valid():
		return {}
	if not _fits(hook, typeof(with)):
		warn("before_send and redaction take one argument, a Dictionary and a String, and give an answer. %s does not, and lets nothing leave." % hook.get_method())
		return {}
	Quiet.listen()
	Quiet.begin()
	# `call` with a function that takes no argument would end this function too, before the line after.
	var given: Variant = hook.callv([with])
	var is_broken := Quiet.end()
	if given is Object:
		warn("before_send and redaction may not wait, and give no object. What they were asked for does not leave.")
	# One that takes another number is not called, and the engine says nothing of it. Of a lambda no more is known.
	if given == null and hook.is_custom() and hook.get_argument_count() != 1:
		return {}
	return {} if is_broken or given is Object else {"given": given}


## Whether a method takes one argument of a kind and gives something, as far as Godot tells. Looked for once: a scene has hundreds.
func _fits(hook: Callable, kind: int) -> bool:
	if hook.is_custom():
		return true
	if not _fitting.has(hook):
		_fitting[hook] = true
		for method: Dictionary in hook.get_object().get_method_list():
			if method["name"] == hook.get_method():
				var arguments: Array = method["args"]
				var defaults: Array = method["default_args"]
				var gives: Dictionary = method["return"]
				var usage: int = gives["usage"]
				_fitting[hook] = not arguments.is_empty() and arguments.size() - defaults.size() <= 1 and arguments[0]["type"] in [TYPE_NIL, kind] \
					and (gives["type"] != TYPE_NIL or usage & PROPERTY_USAGE_NIL_IS_VARIANT != 0)
				break
	return _fitting[hook]


func _is_new(message: String) -> bool:
	_told_lock.lock()
	# A game may name something else each time.
	var is_new := not _told.has(message) and _told.size() < MOST_TOLD
	if is_new:
		_told[message] = true
	_told_lock.unlock()
	return is_new


# --- Waiting: neither a paused game nor `Engine.time_scale` holds it ---


## Calls a method after some time: for what comes again and again, which makes the next call itself. A coroutine that waits in a
## loop is left behind when the game ends, and Godot 4.5 says so in the console.
##
## Both may be called before the autoload is in the tree, as in the `_start` of a module: the time then begins when it is.
func after(seconds: float, what: Callable) -> void:
	if not _node.is_inside_tree():
		_node.tree_entered.connect(func() -> void: after(seconds, what), CONNECT_ONE_SHOT)
		return
	_node.get_tree().create_timer(maxf(seconds, 0.001), true, false, true).timeout.connect(what)


## Calls these one in each frame, in the order they came: what several modules do at the same moment is not felt (9.5).
func in_turn(what: Callable) -> void:
	_turns.append(what)
	if _turns.size() == 1:
		each_frame(_take_a_turn)


func _take_a_turn() -> void:
	var what: Callable = _turns.pop_front()
	if _turns.is_empty():
		each_frame_no_more(_take_a_turn)
	if what.is_valid():
		what.call()


## The autoload leaves: nobody has a turn any more, and whatever holds this lives on without a frame.
func no_more_turns() -> void:
	_turns.clear()
	_is_tidying = false
	for what: Callable in [_take_a_turn, _tidy_some]:
		if _node.get_tree().process_frame.is_connected(what):
			each_frame_no_more(what)


## What the store has to do for some frames has those in which nobody has a turn.
func _tidy() -> void:
	if _is_tidying:
		return
	_is_tidying = true
	if _node.is_inside_tree():
		each_frame(_tidy_some)
	else:
		_node.tree_entered.connect(each_frame.bind(_tidy_some), CONNECT_ONE_SHOT)


func _tidy_some() -> void:
	if _turns.is_empty() and not store.go_on(TIDY_USEC):
		_is_tidying = false
		each_frame_no_more(_tidy_some)


## Calls a method at every frame, paused or not, until `each_frame_no_more`. Only while there is something to do, but for the
## crash module, whose errors come from any thread and at any moment.
func each_frame(what: Callable) -> void:
	_node.get_tree().process_frame.connect(what)


func each_frame_no_more(what: Callable) -> void:
	_node.get_tree().process_frame.disconnect(what)


## Coroutine, for a pause within some work.
func wait(seconds: float) -> void:
	if not _node.is_inside_tree():
		await _node.tree_entered
	await _node.get_tree().create_timer(maxf(seconds, 0.001), true, false, true).timeout


## Coroutine: what `work`, a coroutine without arguments, gives, or null once the seconds are over. The work goes on then.
func within(seconds: float, work: Callable) -> Variant:
	var race := Race.new()
	race.run(work)
	if not race.is_over:
		after(seconds, race.finish.bind(null))
		await race.ended
	return race.result


class Race:
	extends RefCounted
	signal ended()
	var is_over := false
	var result: Variant = null

	func run(work: Callable) -> void:
		var given: Variant = await work.call()
		finish(given)

	func finish(given: Variant) -> void:
		if not is_over:
			is_over = true
			result = given
			ended.emit()
