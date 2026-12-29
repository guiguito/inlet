extends "res://tests/test_case.gd"
## An autoload whose feedback module is on, with a server that is none.

const FakeFeedback := preload("res://tests/fake_feedback.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Pacer := preload("res://addons/inlet/core/pacer.gd")
const FOLDER := "user://inlet-editor/"
const DATABASE := "fdb_123456789012"
const DOOR := {"option_id": "op_a"}

var inlet: Inlet
var feedback: InletFeedback
var server := FakeFeedback.new()
var games: Array[Inlet] = []


func before() -> void:
	clean()


func after() -> void:
	await frames(2)
	for game: Inlet in games:
		if is_instance_valid(game):
			game.free()
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


## Another run of the game, past its first frames. The one before is left as a killed one would.
func start(options: Dictionary = {}) -> void:
	inlet = Inlet.new()
	feedback = inlet.feedback
	games.append(inlet)
	check(inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "version": "1.0.0"}), "setup")
	inlet._core.requests = server
	check(feedback.init({"database_id": DATABASE}.merged(options, true)), "init")
	tree.root.add_child(inlet)
	await frames(3)


## The run is killed: nothing of it goes on, and what it has not written is lost. Its mark goes too, as after three minutes.
func kill() -> void:
	var run: String = inlet._core.runs.id()
	inlet._core.requests = Inlet.Core.Requests.new(null, "https://gone", "ipk_x")
	for module: RefCounted in inlet._modules:
		module.set("_is_started", false)
		module.set("_is_leaving", true)
	inlet._core.runs._is_running = false
	inlet.free()
	DirAccess.remove_absolute(FOLDER + "run-%s.a.json" % run)
	DirAccess.remove_absolute(FOLDER + "run-%s.b.json" % run)


func session(options: Dictionary = {}) -> InletFeedbackSession:
	var made: Dictionary = await feedback.create_session(options)
	check_equal(made["ok"], true, str(made))
	return made["value"]


func answered(options: Dictionary = {}) -> InletFeedbackSession:
	var one := await session(options)
	one.set_answer("el_door", DOOR)
	return one


## The time a run waits after a failure has passed.
func online() -> void:
	server.is_off = false
	for one: Inlet in games:
		if is_instance_valid(one):
			one.feedback._pacer.answered()
			one.feedback._rested()


func waiting() -> PackedStringArray:
	return inlet._core.store.keys("submission-")


func on_disk(text: String) -> bool:
	for name: String in DirAccess.get_files_at(FOLDER):
		if FileAccess.get_file_as_string(FOLDER + name).contains(text):
			return true
	return false


static func error_of(result: Dictionary) -> String:
	return Json.text_of(Json.dictionary_of(result, "error"), "code")


static func png(side: int = 8) -> PackedByteArray:
	var image := Image.create_empty(side, side, false, Image.FORMAT_RGB8)
	image.fill(Color.RED)
	return image.save_png_to_buffer()
