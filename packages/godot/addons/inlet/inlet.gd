extends Node
## The autoload `Inlet`: starts the modules, and tells them what happens to the game.

const Core := preload("core/core.gd")
const Module := preload("core/module.gd")
const Pictures := preload("feedback/pictures.gd")
const Runs := preload("core/runs.gd")

## Seconds. A store's overlay takes the focus at each notification (GD-033).
const SEND_ON_FOCUS_LOSS_EVERY := 10.0
## GD-022: playing is noticed once a minute, or twice in a session's timeout when that is shorter.
const NOTICE_PLAY_EVERY := 60.0
## A worn stick keeps no session alive.
const HALF_OF_ITS_COURSE := 0.5

## What the SDK does, in detail. Also printed with the setting `inlet/debug`.
signal debug_message(message: String, detail: Variant)

var _core := Core.new(self)

## What goes wrong in the game (GD-040).
var crash := InletCrash.new(_core, &"crash")
## How the game is used (GD-050).
var analytics := InletAnalytics.new(_core, &"analytics")
## Values the team changes without an update (GD-060).
var config := InletConfig.new(_core, &"config")
## What a player answers to a form of the team (GD-070).
var feedback := InletFeedback.new(_core, &"feedback")
## What a player writes to the team, and its answers (GD-080).
var support := InletSupport.new(_core, &"support")

# In the order they start: crash, analytics, config, feedback, support. Each task adds its own here and above.
var _modules: Array[Module] = [crash, analytics, config, feedback, support]

# Started, and not told of their first frame yet.
var _new: Array[Module] = []
# To be told that the runs were looked at, one in each frame.
var _to_tell: Array[Module] = []
var _is_past_first_frame := false
var _is_setup_refused := false
var _is_running := false
## Pictures at work on a thread: `take_screenshot` with `hdr_2d`.
var _jobs: Array[Pictures.Apart] = []
var _away_since: PackedFloat64Array = []
var _sent_at := -INF


func _init() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_core.store.is_held = true
	_core.debug_message.connect(debug_message.emit)
	_core.identity.forgotten.connect(_forget)
	_core.started.connect(_started_one)
	_core.runs.looked.connect(_runs_looked_at)
	analytics.crash_reporting = crash.is_watching
	config.record_experiments = analytics.record_experiments
	# GD-004: here and not in `_ready`, before the scripts of the other autoloads are read.
	if _core.common["auto_start"] == true:
		_start_those_with_a_database()


## Gives in code what the Project Settings would: `base_url`, `publishable_key`, `version`, `build`, `id`, `send_from_editor`,
## `debug`. Its values win over the settings. False when they are refused, and the console says why.
func setup(options: Dictionary) -> bool:
	if not _core.is_on_main("setup"):
		return false
	if _core.requests != null:
		_core.warn("setup was called again, or after a module started, and changes nothing.")
		return true
	var known := {}
	for option: Variant in options:
		var name := str(option)
		var fitted: Variant = Core.Settings.fitted(options[option], _core.common[name]) if _core.common.has(name) else null
		if fitted != null:
			known[name] = fitted
		else:
			_core.warn("setup has no option %s, or it is of another kind." % name)
	var wrong := _core.connect_to(known)
	if wrong != "":
		_core.refuse("setup is refused: %s" % wrong)
		_is_setup_refused = true
		return false
	if _core.common["auto_start"] == true:
		_start_those_with_a_database()
	return true


## Who is signed in, for every module; an empty text or null for nobody.
func set_user_id(id: Variant) -> void:
	if _core.is_on_main("set_user_id"):
		# What went wrong in this frame is of who was there.
		crash._take_in_all()
		_share_one_look(_core.identity.set_user_id.bind(id))


## A sign-out: nobody is signed in, and a new session begins (AN-226).
func reset() -> void:
	if _core.is_on_main("reset"):
		crash._take_in_all()
		_share_one_look(_core.identity.set_user_id.bind(null))
		_core.identity.rotate(Core.Identity.RESET)


func _share_one_look(work: Callable) -> void:
	var was_shared := _core.store.is_shared
	_core.store.is_shared = true
	work.call()
	_core.store.is_shared = was_shared


## Waits until everything has left, or the time is over. For a game that chooses to, before it quits (GD-035). Called before the
## first frame, it waits for that too.
func flush(seconds: float = 5.0) -> void:
	if not _core.is_on_main("flush") or (_is_past_first_frame and not is_inside_tree()):
		return
	await _core.within(seconds, _send_all)


## GD-072: what the game shows, once it is drawn, without the nodes of `hidden`, which are shown again. Null where nothing is
## drawn, as on a server, and where it cannot be. The SDK never takes one by itself, nor sends it. Coroutine.
func take_screenshot(hidden: Array[Node] = []) -> Image:
	if not _core.is_on_main("take_screenshot") or not is_inside_tree() or DisplayServer.get_name() == "headless":
		return null
	return await Pictures.to_srgb_apart(await hidden_while(hidden, get_tree(), _draw_now), _jobs)


## `draw` with these hidden, and they are as they were once it is done.
static func hidden_while(hidden: Array[Node], tree: SceneTree, draw: Callable) -> Image:
	var were: Array[int] = []
	for one: Variant in hidden:
		if not is_instance_valid(one):
			continue
		var node: Node = one
		# A CanvasItem, a CanvasLayer, a Node3D or a Window: whatever has `visible`.
		var shown: Variant = node.get(&"visible")
		if shown is bool and shown == true:
			node.set(&"visible", false)
			were.append(node.get_instance_id())
	# The next frame: what a container does of a hidden node is done, and the scene may have been left.
	await tree.process_frame
	var image: Image = draw.call()
	for id: int in were:
		var node := instance_from_id(id) as Node
		if node != null:
			node.set(&"visible", true)
	return image


## Drawn here and now, and not shown, so that the player sees nothing go.
func _draw_now() -> Image:
	if not DisplayServer.window_can_draw():
		return null
	RenderingServer.force_draw(false)
	var texture := get_viewport().get_texture()
	return texture.get_image() if texture != null else null


func _send_all() -> void:
	# What an earlier run left is known once the modules were told of it.
	while not _is_past_first_frame or not _new.is_empty() or not _to_tell.is_empty():
		await _core.wait(0.0)
	# All at once: one that waits for its `429` does not hold the others.
	var left: Array[int] = [0]
	for module: Module in _started():
		left[0] += 1
		_send_one(module, left)
	while left[0] > 0:
		await _core.wait(0.05)


func _send_one(module: Module, left: Array[int]) -> void:
	await module._send_all()
	left[0] -= 1


func _started() -> Array[Module]:
	return _modules.filter(func(module: Module) -> bool: return module._is_started)


func _start_those_with_a_database() -> void:
	# `setup` may still give what is missing: whatever is wrong is said at the first frame.
	if _core.requests == null and not _is_past_first_frame and Core.Settings.wrong(_core.common) != "":
		return
	for module: Module in _modules:
		if not module._is_started and Core.Settings.of(module._name)["database_id"] != "" and module._starts_by_itself():
			module.init()


# --- What happens to the game ---


func _started_one(module: Module) -> void:
	# Once, also when it was closed and started again within a frame.
	if not _new.has(module):
		_new.append(module)
	if _is_past_first_frame and not get_tree().process_frame.is_connected(_welcome):
		get_tree().process_frame.connect(_welcome, CONNECT_ONE_SHOT)


func _ready() -> void:
	get_tree().process_frame.connect(_first_frame, CONNECT_ONE_SHOT)


## The `_ready` of every autoload and of the first scene has run: their hooks are there (GD-004).
func _first_frame() -> void:
	_is_past_first_frame = true
	if _core.requests == null and _core.common["auto_start"] == true and not _is_setup_refused:
		_start_those_with_a_database()
	_welcome()


## Those that started since the last frame. Nothing is written, nor listened to, for a project that uses no module.
func _welcome() -> void:
	if _new.is_empty():
		return
	var is_first := not _is_running
	_core.store.is_shared = true
	if is_first:
		_begin()
	var welcomed := _new
	_new = []
	for module: Module in welcomed:
		if module._is_started:
			module._first_frame()
	if is_first:
		_core.runs.look()
	else:
		_tell_of_the_runs(welcomed)


func _begin() -> void:
	_is_running = true
	_core.store.is_held = false
	_core.runs.begin()
	_core.after(Runs.LOOK_AT_THE_OLD_AFTER, _look_again.bind(true))
	_core.after(Runs.LOOK_AGAIN_AFTER, _look_again.bind(false))
	get_window().window_input.connect(_played)
	if _core.page != null:
		_core.page.hidden.connect(_page_hidden)
		_core.page.shown.connect(_come_back)
		_core.page.every(Runs.TOUCH_EVERY, _touch_once)
	else:
		_core.after(Runs.TOUCH_EVERY, _touch)


## In the middle of play: the folder has a frame, then each run that may be dead, then each module.
func _look_again(only_the_old: bool) -> void:
	_core.in_turn(_core.store.look)
	for key: String in _core.runs.suspects(only_the_old):
		_core.in_turn(_core.runs.judge.bind(key))
	_core.in_turn(_core.runs.looked.emit)


func _touch_once() -> void:
	_core.identity.follow_the_device()
	_core.runs.touch()


func _touch() -> void:
	_touch_once()
	_core.after(Runs.TOUCH_EVERY, _touch)


## GD-022: any input, whether or not a node dealt with it. What it was is not kept, and none is looked at until the next is due.
func _played(event: InputEvent) -> void:
	if event is InputEventJoypadMotion:
		var motion: InputEventJoypadMotion = event
		if absf(motion.axis_value) <= HALF_OF_ITS_COURSE:
			return
	_core.identity.session_id(true)
	get_window().window_input.disconnect(_played)
	_core.after(minf(NOTICE_PLAY_EVERY, _core.identity.session_timeout / 2.0), _notice_play)


func _notice_play() -> void:
	get_window().window_input.connect(_played)


func _notification(what: int) -> void:
	match what:
		NOTIFICATION_APPLICATION_FOCUS_OUT:
			_go_away()
		NOTIFICATION_APPLICATION_PAUSED:
			# It comes after the loss of the focus, which may have sent already, and before what the game does of both.
			_sent_at = -INF
			_go_away()
			_core.is_put_away = true
			_core.store.go_on(INF)
			_core.runs.rest(true)
		NOTIFICATION_APPLICATION_RESUMED:
			_core.is_put_away = false
			_core.runs.rest(false)
			_come_back()
		NOTIFICATION_APPLICATION_FOCUS_IN:
			_come_back()


func _go_away() -> void:
	if not _is_running:
		return
	if _away_since.is_empty():
		_away_since = _core.clock.moment()
	var may_send := _core.clock.ticks() - _sent_at >= SEND_ON_FOCUS_LOSS_EVERY
	if may_send:
		_sent_at = _core.clock.ticks()
	for module: Module in _started():
		module._away(may_send)


func _come_back() -> void:
	if not _is_running or _away_since.is_empty():
		return
	var seconds := _core.clock.since(_away_since)
	_away_since = []
	for module: Module in _started():
		module._back(seconds)


func _page_hidden() -> void:
	if _away_since.is_empty():
		_away_since = _core.clock.moment()
	for module: Module in _started():
		module._page_hidden()
	_core.store.go_on(INF)


## The game ends: `quit`, a closed window, a restart it asked for. A run that dies does not come here (GD-046).
func _exit_tree() -> void:
	if _core.requests == null:
		_core.store.finish()
		_core.no_more_turns()
		return
	# A game that quits before its first frame: what waited for the hooks is written all the same.
	_welcome()
	for module: Module in _started():
		module._leave()
	_is_running = false
	for job: Pictures.Apart in _jobs.duplicate():
		job.finish()
	_core.requests.close()
	_core.store.finish()
	_core.no_more_turns()
	_core.runs.leave()


func _runs_looked_at() -> void:
	_tell_of_the_runs(_started())


func _tell_of_the_runs(modules: Array[Module]) -> void:
	for module: Module in modules:
		if not _to_tell.has(module):
			_to_tell.append(module)
			_core.in_turn(_tell_the_next)
	_core.store.is_shared = not _to_tell.is_empty()


func _tell_the_next() -> void:
	var module: Module = _to_tell.pop_front()
	if module._is_started:
		module._runs_looked_at()
	if _to_tell.is_empty():
		_core.store.is_shared = false


## Every module, started or not (GD-024), forgets what it holds in memory. What is on the device is the store's to forget: it
## began when `forgotten` was said.
func _forget() -> void:
	_core.store.hides_keys = true
	for module: Module in _modules:
		module._forget()
	_core.store.hides_keys = false
