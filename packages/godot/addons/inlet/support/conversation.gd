class_name InletConversation
extends RefCounted
## One conversation, for the scene that shows it (GD-080). It holds nothing of it: the module does, and drops it when the person
## changes. Being listened to is what makes it asked for: connect a method of the scene to `changed`, which Godot disconnects when
## the scene is freed, and call `release` where it is hidden.

## What `get_snapshot` gives is another.
signal changed(snapshot: Dictionary)

## The conversation it is now: opened, merged into another, or continued by one (SU-013, SU-017).
var _at: String
## The one object of who was there: signing in changes it in place, leaving replaces it.
var _person: InletSupport.Person
var _module: InletSupport
var _snapshot: Dictionary = {}
var _seen := -1
var _told: Dictionary = {}


## `Inlet.support.open_conversation` and `Inlet.support.conversation` make them.
func _init(module: InletSupport, at: String, person: InletSupport.Person) -> void:
	_module = module
	_at = at
	_person = person


## `{conversation, entries, images, can_rate, rating, status}`, read-only, and the same until something changes. `conversation` and
## `rating` are null while there is none. An entry is `sent`, `sending` or `failed`, with a `reason`.
func get_snapshot() -> Dictionary:
	if _seen != _module._version:
		_seen = _module._version
		var now := _module._view(self)
		if _snapshot.is_empty() or now != _snapshot:
			InletConfig._freeze(now)
			_snapshot = now
	return _snapshot


## At most 10,000 characters. It takes the images added before it, and is in the snapshot at once.
func send(text: String) -> void:
	if _module._may(&"send"):
		_module._send(self, text)


## Uploads it now, for the next message: an `Image` or a `Texture2D`, made to fit, or the bytes of a picture or the path of one. Gives
## the ID it has in the snapshot.
func add_image(image: Variant) -> String:
	return _module._add_image(self, image, false) if _module._may(&"add_image") else ""


func remove_image(id: String) -> void:
	if _module._may(&"remove_image"):
		_module._remove_image(self, id)


## An image or another file of an entry, by the ID in its `attachments`: `{ok, value}` with an `ImageTexture`, or with the bytes of
## what is no image, which a game never opens by itself; or `{ok, reason}`. Asked for each time, and held nowhere. Coroutine.
func load_image(id: String) -> Dictionary:
	# Held until the end, also when the game lets go of it.
	var held := self
	if not _module._may(&"load_image"):
		return {"ok": false, "reason": "not-found"}
	return await _module._load_image(held, id)


## Takes a failed message away. One that is still being sent stays.
func discard(message_id: String) -> void:
	if _module._may(&"discard"):
		_module._discard(self, message_id)


## What is shown was read.
func mark_read() -> void:
	if _module._may(&"mark_read"):
		_module._mark_read(self)


## Whether the solution that the snapshot asks about (`can_rate`) helped: `yes` or `no`, and up to 1,000 characters. Left null, what was
## written with this same answer stays. `{ok}`, or `{ok, reason}`: it is not kept for later, so say so to the player. Coroutine.
func rate(answer: String, comment: Variant = null) -> Dictionary:
	var held := self
	if not _module._may(&"rate"):
		return {"ok": false, "reason": "not-found"}
	return await _module._rate(held, answer, comment)


## No longer shown, and its images that were not sent are taken back. What was sent still leaves.
func release() -> void:
	for one: Dictionary in changed.get_connections():
		var listener: Callable = one["callable"]
		changed.disconnect(listener)
	for image: Dictionary in get_snapshot()["images"]:
		remove_image(str(image["id"]))


func _tell() -> void:
	var now := get_snapshot()
	if not is_same(now, _told):
		_told = now
		changed.emit(now)
