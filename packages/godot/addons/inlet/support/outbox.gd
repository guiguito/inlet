extends RefCounted
## The messages that wait for the server's answer (SU-163), each a value of its own on the device, under the run that wrote it.
##
## `items` are those of who is here now, in the order they were written; those of anybody else are on the device alone. A message is
## sent by the run that has it: what another window writes is left to it, and what a run that died left is taken by one alone.

const Core := preload("../core/core.gd")
const Json := preload("../core/json.gd")
const Store := preload("../core/store.gd")
const Text := preload("../core/text.gd")

const KIND := "message"
const MOST := 20
const OLDEST_MS := 7 * 24 * 3600 * 1000
## In `Item.after`: what was there before it was not known.
const UNKNOWN := "?"


class Picture:
	extends RefCounted
	var id := ""
	var name := "image"
	## Once uploaded. Kept, since the message must name the same each time (SU-037).
	var attachment_id := ""
	## Refused: the message goes without it, or failed with it.
	var is_left := false


class Item:
	extends RefCounted
	var key := ""
	var message_id := ""
	## The hash of the user it was written under, empty for nobody (SU-163).
	var owner := ""
	## One of the server's, or a key of our own for one it does not know yet: the first message of that one opens it.
	var conversation := ""
	## What `before_send` gave, as the server reads it: the same each time.
	var body := {}
	var pictures: Array[Picture] = []
	var at := 0
	## The hash of the device's secret it was written under, empty when there was none. Of no meaning when there was a token.
	var device := ""
	var had_token := false
	## The last entry it was written after, empty when there was none. One that failed stands there.
	var after := UNKNOWN
	## Its pictures expired, and were uploaded once more.
	var was_again := false
	## Final, and of this run alone: it is not on the device any more.
	var reason := ""
	## Before the first frame: what the hooks have not seen, and is nowhere but here.
	var said := {}
	var own_attributes := {}
	var ending := ""

	func is_raw() -> bool:
		return not said.is_empty()

	func to_dictionary() -> Dictionary:
		return {
			"message_id": message_id, "owner": owner, "conversation": conversation, "body": body, "at": at, "device": device, "had_token": had_token,
			"after": after, "was_again": was_again, "pictures": pictures.map(func(one: Picture) -> Dictionary:
				return {"id": one.id, "name": one.name, "attachment_id": one.attachment_id, "is_left": one.is_left}),
		}


var items: Array[Item] = []
var _core: Core
var _ending := ""


func _init(core: Core) -> void:
	_core = core


## Of which database. What waits in memory for the hooks stays, for the one it was written to.
func open(ending: String) -> void:
	_ending = ending
	keep_only("")


## Out of memory: all that is not of `owner`. What the hooks have not seen yet is nowhere else, and stays.
func keep_only(owner: String, is_here: bool = false) -> void:
	items = items.filter(func(item: Item) -> bool: return item.is_raw() or (is_here and item.owner == owner))


## What an earlier run left, or this one for somebody who is back. What nobody had written is of who is here now. Whether anything
## was found.
func load(owner: String) -> bool:
	var known: Dictionary[String, String] = {}
	for item: Item in items:
		known[item.message_id] = item.key
	var now := _core.clock.now()
	var has_found := false
	for key: String in _core.store.keys(KIND + "-"):
		if not _core.runs.is_free(key) or known.values().has(key):
			continue
		var item := _item_of(key, _core.store.read(key))
		# A week is the longest it is kept, for whatever database it was.
		if item == null or now - item.at > OLDEST_MS:
			_core.store.remove(key)
			continue
		if not key.ends_with("-" + _ending) or not item.owner in ["", owner]:
			continue
		if known.has(item.message_id):
			# A run that died while it took it left both.
			_core.store.remove(key)
			continue
		known[item.message_id] = key
		if item.owner != owner:
			item.owner = owner
			_write(item)
		items.append(item)
		has_found = true
	items.sort_custom(func(a: Item, b: Item) -> bool: return a.at < b.at or (a.at == b.at and a.key < b.key))
	# Written by a clock that was ahead: their week counts from now, in the order they had.
	for index: int in range(items.size() - 1, -1, -1):
		if items[index].at > now:
			items[index].at = now
			save(items[index])
		now = mini(now, items[index].at) - 1
	return has_found


## The time of a new one: after all that wait, whatever the clock says.
func next_time() -> int:
	return maxi(_core.clock.now(), items[-1].at + 1 if not items.is_empty() else 0)


## False when it nests too deep to be kept or sent.
func add(item: Item) -> bool:
	item.key = _new_key(item.ending)
	return Json.write(item.to_dictionary()) != "" and (_write(item) or _core.store.has(item.key))


## Written again after a change. One that another window forgot, or sent, does not come back by that.
func save(item: Item) -> void:
	if item.reason == "" and not item.is_raw() and _core.store.has(item.key):
		_write(item)


func remove(item: Item) -> void:
	items.erase(item)
	settle(item)


## The server has answered, or it can never leave: off the device.
func settle(item: Item) -> void:
	if item.key != "":
		_core.store.remove(item.key)


## Before it is sent: whether it still waits, and is this run's alone. What it is not is out of memory.
func claim(item: Item) -> bool:
	take_over(item.conversation)
	if not _core.store.has(item.key):
		items.erase(item)
	return items.has(item)


## What another run left of a conversation is this run's from now on, all of it, or none: of two that found it, one opens it. The first
## message decides, since both begin with it.
func take_over(conversation: String) -> void:
	var left := items.filter(func(item: Item) -> bool:
		return item.conversation == conversation and item.reason == "" and not item.is_raw() and Store.run_of(item.key) != _core.runs.id())
	var is_ours := left.all(func(item: Item) -> bool: return _core.store.has(item.key))
	for item: Item in left:
		if is_ours and not _take(item):
			is_ours = item != left[0]
			items.erase(item)
		if not is_ours:
			items.erase(item)


func _take(item: Item) -> bool:
	var before := item.key
	item.key = _new_key(before.get_slice("-", 3))
	# The new one first: were the game killed between the two, there are two, and the server takes one.
	_write(item)
	if _core.store.take(before).is_empty():
		if not _core.store.has(before):
			_core.store.remove(item.key)
			return false
		# The device does not let go of it.
		_core.store.remove(before)
	return true


## What waits on the device for a conversation of our own is for what it became, also what is not in memory, as of somebody who left.
func follow(from: String, to: String) -> void:
	for key: String in _core.store.keys(KIND + "-"):
		var kept := _core.store.read(key) if _core.runs.is_free(key) else {}
		if kept.get("conversation") is String and kept["conversation"] == from:
			kept["conversation"] = to
			_core.store.write(key, kept)


## Whoever signs in first takes over what nobody had written (SU-163), in every run and database, so that nobody after them does.
func stamp(owner: String) -> void:
	for item: Item in items:
		if item.owner == "":
			item.owner = owner
	for key: String in _core.store.keys(KIND + "-"):
		var kept := _core.store.read(key)
		if kept.get("owner") is String and kept["owner"] == "":
			kept["owner"] = owner
			_core.store.write(key, kept, true)


## Everything, of every person, run and database.
func forget() -> void:
	items.clear()
	for key: String in _core.store.keys(KIND + "-"):
		_core.store.remove(key)


## AN-225.
func forget_installation() -> void:
	for item: Item in items:
		item.body.erase("installationId")
	for key: String in _core.store.keys(KIND + "-"):
		var kept := _core.store.read(key)
		if Json.dictionary_of(kept, "body").erase("installationId"):
			_core.store.write(key, kept, true)


func _new_key(ending: String) -> String:
	return Store.key_of(KIND, _core.runs.id(), Text.uuid_v7(_core.clock.now()).replace("-", ""), ending)


func _write(item: Item) -> bool:
	return _core.store.write(item.key, item.to_dictionary())


## As a stranger may have written it: what the server would refuse is left for it to say, and what cannot be one is none.
static func _item_of(key: String, kept: Dictionary) -> Item:
	var item := Item.new()
	item.key = key
	item.ending = key.get_slice("-", 3)
	item.message_id = Text.normalize_uuid(Json.text_of(kept, "message_id"))
	item.owner = Json.text_of(kept, "owner")
	item.conversation = Json.text_of(kept, "conversation")
	item.body = Json.dictionary_of(kept, "body")
	item.at = Json.whole_of(kept, "at")
	item.device = Json.text_of(kept, "device")
	item.had_token = Json.yes_of(kept, "had_token")
	item.after = Json.text_of(kept, "after")
	item.was_again = Json.yes_of(kept, "was_again")
	if item.message_id == "" or item.conversation == "" or item.at < 0 or not kept.get("owner") is String or Json.text_of(item.body, "text") == "":
		return null
	for one: Variant in Json.list_of(kept, "pictures"):
		var picture := Picture.new()
		var given: Dictionary = one if one is Dictionary else {}
		picture.id = Json.text_of(given, "id")
		picture.name = Json.text_of(given, "name")
		picture.attachment_id = Json.text_of(given, "attachment_id")
		picture.is_left = Json.yes_of(given, "is_left")
		item.pictures.append(picture)
	return item
