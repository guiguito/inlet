extends Node
## What tools/crash-exported.mjs exports, runs, and kills: <game> --headless -- err | stay | die. It says how it goes on.

const PASSWORD := "hunter2-of-zoe"

@onready var inlet: Inlet = get_node("/root/Inlet")


const Inlet := preload("res://addons/inlet/inlet.gd")


func _ready() -> void:
	inlet.crash.sent.connect(func(_id: String, _report: Dictionary, envelope: Dictionary) -> void: _tell("sent", envelope))
	inlet.crash.dropped.connect(func(_id: String, reason: String, _detail: Variant) -> void: _tell("dropped", reason))
	_tell("started", {"debug": OS.is_debug_build(), "watching": inlet.crash.is_watching(), "arguments": OS.get_cmdline_user_args()})
	await get_tree().process_frame
	match "".join(OS.get_cmdline_user_args()):
		"err":
			_look_for_the_door()
			_open_the_door()
			_close_the_door()
			_read_the_handle({"zoe@example.com": 1})
			var thread := Thread.new()
			thread.start(_close_the_door)
			thread.wait_to_finish()
			await _fail_by_itself()
			print("The password is ", PASSWORD)
			await inlet.flush(10.0)
			await get_tree().create_timer(1.0).timeout
			_tell("cost", _cost())
			get_tree().quit()
		"all":
			# Engine errors that no script of the game caused, too: without call stacks, none can be told from the SDK's own by its frames.
			inlet.crash.close()
			inlet.crash.init({"engine_errors": true})
			await get_tree().process_frame
			_look_for_the_door()
			await _fail_by_itself()
			await inlet.flush(10.0)
			get_tree().quit()
		"die":
			await get_tree().create_timer(1.0).timeout
			OS.crash("as an engine does")


## The server that waits there speaks no TLS: the engine says so, on the thread of the SDK's request.
func _fail_by_itself() -> void:
	var url := str(ProjectSettings.get_setting("inlet/base_url")).replace("http://", "https://")
	await Inlet.Core.Requests.new(inlet, url, "ipk_x").send(HTTPClient.METHOD_GET, "/", {}, PackedByteArray(), 5.0)


func _look_for_the_door() -> void:
	get_node("Zoé/Door")


func _open_the_door() -> void:
	push_error("Zoé cannot open it with ", PASSWORD)


func _close_the_door() -> void:
	push_error("Zoé cannot open it with ", PASSWORD)


func _read_the_handle(door: Variant) -> void:
	print(door["bob@example.com"])


## Of an error that repeats, the logger's part alone, in milliseconds.
func _cost() -> float:
	var traces := Engine.capture_script_backtraces(false)
	var again := func() -> void: inlet.crash._catcher._log_error("push_error", "a.cpp", 1, "the door", "", false, Logger.ERROR_TYPE_ERROR, traces)
	var began := Time.get_ticks_usec()
	for _i: int in 2000:
		again.call()
	var cost := (Time.get_ticks_usec() - began) / 2_000_000.0
	# It would be kept as the game quits, and sent by the next run.
	inlet.crash._catcher.forget()
	return cost


func _tell(what: String, detail: Variant) -> void:
	print("TOLD ", JSON.stringify([what, detail]))
