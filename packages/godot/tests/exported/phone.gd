extends Node
## What tools/phone.mjs exports, puts away and kills on an Android emulator. Each start uses all five modules once.

const Inlet := preload("res://addons/inlet/inlet.gd")

@onready var inlet: Inlet = get_node("/root/Inlet")

var _worst := 0.0
var _frames := 0


func _ready() -> void:
	inlet.crash.dropped.connect(func(_id: String, reason: String, _detail: Variant) -> void: _tell("crash_dropped", reason))
	inlet.analytics.dropped.connect(func(_id: String, reason: String, _detail: Variant) -> void: _tell("event_dropped", reason))
	_tell("started", {"version": OS.get_version(), "watching": inlet.crash.is_watching(), "alias": OS.get_version_alias()})
	_measure()
	_tell("config", {"ready": await inlet.config.ready(5.0), "boss_health": inlet.config.get_int("boss_health", 1), "source": inlet.config.get_details("boss_health")["source"]})
	inlet.analytics.track("level_done", {"params": {"level": 3}})
	push_error("the door is stuck")
	var opened := await inlet.feedback.create_session()
	if opened["ok"]:
		var session: InletFeedbackSession = opened["value"]
		session.set_answer("el_000000000002", {"option_id": "op_aaaaaaaaaaaa"})
		var shot: Image = await inlet.take_screenshot()
		_tell("shot", shot.get_size() if shot != null else Vector2i.ZERO)
		var added := await session.add_screenshot("el_000000000006", shot)
		var ended := await session.submit()
		_tell("submitted", [added["ok"], ended["status"]])
	else:
		_tell("submitted", [false, str(opened["error"])])
	var talk := inlet.support.open_conversation("The door is stuck, from a phone")
	talk.changed.connect(_on_talk.bind(talk))
	await inlet.flush(10.0)
	_tell("done", {"worst_frame_ms": _worst, "session": inlet.analytics.get_session_id(), "installation": inlet.analytics.get_installation_id()})


var _told_status := ""


func _on_talk(_now: Dictionary, talk: InletConversation) -> void:
	var said := JSON.stringify(talk.get_snapshot())
	if said != _told_status:
		_told_status = said
		_tell("talk", said.left(160))


func _process(_delta: float) -> void:
	_frames += 1
	if _frames > 30:
		_worst = maxf(_worst, Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0)


## The budgets of 9.5, on this device.
func _measure() -> void:
	var began := Time.get_ticks_usec()
	for _i: int in 50:
		inlet.analytics.track("tick", {"params": {"n": 1, "door": "red"}})
	var track := (Time.get_ticks_usec() - began) / 50.0
	began = Time.get_ticks_usec()
	inlet.crash.capture_message("measured")
	_tell("cost_us", {"track": track, "capture_message": Time.get_ticks_usec() - began})


func _notification(what: int) -> void:
	if what == NOTIFICATION_APPLICATION_PAUSED and inlet != null:
		_tell("paused", true)
	elif what == NOTIFICATION_APPLICATION_RESUMED and inlet != null:
		_tell("resumed", true)
	elif what == NOTIFICATION_APPLICATION_FOCUS_OUT and inlet != null and inlet.analytics._is_started:
		inlet.analytics.track("put_away")


func _tell(what: String, detail: Variant) -> void:
	print("TOLD ", JSON.stringify([what, detail]))
