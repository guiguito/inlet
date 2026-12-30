extends RefCounted
## What the deployment serves (GD-036): `/v1/health`, asked once for all modules.

const Clock := preload("clock.gd")
const Pacer := preload("pacer.gd")
const Requests := preload("requests.gd")

const AGAIN := 600.0

signal said(message: String)
signal _was_answered()

var _clock: Clock
var _requests: Requests
var _pacer: Pacer
## What the server itself asked for, which nothing shortens.
var _pause: Pacer
var _capabilities: PackedStringArray = []
var _is_known := false
var _is_asking := false
var _asked_at := 0.0
var _told: Dictionary[String, bool] = {}


func _init(clock: Clock, requests: Requests) -> void:
	_clock = clock
	_requests = requests
	_pacer = Pacer.new(clock)
	_pause = Pacer.new(clock)


## Whether it serves a capability. No also while it cannot be asked: a module keeps what waits and calls this again at its next
## turn, which costs nothing before there is a reason to ask again. Coroutine.
func lists(capability: String) -> bool:
	if not knows(capability) and _is_due():
		if _is_asking:
			await _was_answered
		else:
			await _ask()
	if _is_known and not knows(capability) and not _told.has(capability):
		_told[capability] = true
		said.emit("This Inlet does not serve %s, or not yet. What waits is kept, and it is asked again every ten minutes." % capability)
	return knows(capability)


## Something happened, as a player who writes or comes back: what is not known yet is asked for at the next turn, however often it
## could not be.
func hurry() -> void:
	if not _is_known:
		_pacer.answered()


## Seconds that the server asked to wait before it is asked again, or 0.
func wait_left() -> float:
	return _pause.seconds_left()


## The same without asking, for a page that closes (AN-241).
func knows(capability: String) -> bool:
	return _capabilities.has(capability)


## Whether it has answered once: what it does not list is then not there, rather than not known.
func is_known() -> bool:
	return _is_known


func _is_due() -> bool:
	return _is_asking or (_pacer.is_open() and _pause.is_open() and (not _is_known or _clock.ticks() - _asked_at >= AGAIN))


func _ask() -> void:
	_is_asking = true
	var answer := await _requests.send(HTTPClient.METHOD_GET, Requests.HEALTH, {}, PackedByteArray(), Requests.TIMEOUT)
	var status: int = answer["status"]
	var body: Variant = answer["body"]
	var said: Dictionary = body if body is Dictionary else {}
	# A 200 without the list is of something in front of the server.
	if status == 200 and said.get("capabilities") is Array:
		_capabilities = PackedStringArray()
		for one: Variant in Requests.Json.list_of(said, "capabilities"):
			if one is String:
				var name: String = one
				_capabilities.append(name)
		_is_known = true
		_asked_at = _clock.ticks()
		_pacer.answered()
	else:
		_pacer.failed()
		var retry_after: float = answer["retry_after"]
		if retry_after > 0.0:
			_pause.paused(retry_after)
	_is_asking = false
	_was_answered.emit()
