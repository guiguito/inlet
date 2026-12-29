extends "res://tests/test_case.gd"
## An autoload whose analytics module is on, as in an exported game, with a server that is none.

const FakeServer := preload("res://tests/fake_server.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const StoreFiles := preload("res://addons/inlet/core/store_files.gd")
const FOLDER := "user://inlet-editor/"
const DATABASE := "adb_123456789012"
const CONFIG := "cfg_123456789012"

var inlet: Inlet
var analytics: InletAnalytics
var server := FakeServer.new()
var drops: Array[Array] = []
var games: Array[Inlet] = []


func before() -> void:
	clean()


func after() -> void:
	# Not from within the coroutine that resumed the test: the SDK goes on after it.
	await tree.process_frame
	for game: Inlet in games:
		if is_instance_valid(game):
			game.free()
	for name: String in ["analytics/enabled", "config/installation_id", "config/activation", "analytics/database_id"]:
		ProjectSettings.set_setting("inlet/" + name, null)
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


## The autoload of a run that is set up, and not in the tree: no module has started.
func game(from_editor: bool = true) -> Inlet:
	inlet = Inlet.new()
	analytics = inlet.analytics
	games.append(inlet)
	check(inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "version": "1.0.0", "send_from_editor": from_editor}), "setup")
	inlet._core.requests = server
	inlet._core.health = Inlet.Core.Health.new(inlet._core.clock, server)
	analytics.dropped.connect(func(_id: String, reason: String, detail: Variant) -> void: drops.append([reason, detail]))
	return inlet


## Another run of the game, past its first frames. The one before is left as a killed one would.
func start(options: Dictionary = {}) -> void:
	game()
	check(analytics.init({"database_id": DATABASE}.merged(options)), "init")
	await enter()


func enter() -> void:
	tree.root.add_child(inlet)
	await frames(3)


## The run is killed: nothing of it goes on, and what it has not written is lost.
func kill() -> void:
	inlet._core.requests = Inlet.Core.Requests.new(null, "https://gone", "ipk_x")
	for module: RefCounted in inlet._modules:
		module.set("_is_started", false)
		module.set("_generation", 1000)
	inlet._core.runs._is_running = false
	inlet.free()


func names(events: Array[Dictionary]) -> PackedStringArray:
	var found := PackedStringArray()
	for event: Dictionary in events:
		found.append(str(event["name"]))
	return found


func flush() -> Array[Dictionary]:
	await analytics.flush(5.0)
	return server.events()


## The network is back, and the time a run waits after a failure has passed.
func online() -> void:
	server.is_off = false
	for one: Inlet in games:
		if is_instance_valid(one):
			one._core.health = Inlet.Core.Health.new(one._core.clock, server)
			one.analytics._pacer.answered()
			one.analytics._is_resting = false


## Whether any file of the folder holds the text.
func on_disk(text: String) -> bool:
	for name: String in DirAccess.get_files_at(FOLDER):
		if FileAccess.get_file_as_string(FOLDER + name).contains(text):
			return true
	return false
