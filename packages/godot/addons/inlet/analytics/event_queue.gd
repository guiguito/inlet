extends RefCounted
## The events that wait (AN-231, GD-032, 9.4): in memory, the oldest first, and on the device in segments of at most a hundred,
## added at the end by the run that writes them, each removed once all of it was answered or dropped. Until then, a row
## `{gone}` names those of it that were, so that no start brings them back (AN-233).
##
## An item is `{event, standard, resolve, text, segment}`: the envelope as it leaves, whether it is one of the SDK's own,
## whether `crashReporting` is still to be decided, its JSON once it was made, and its key once it is written.

const Core := preload("../core/core.gd")
const Json := preload("../core/json.gd")
const Store := preload("../core/store.gd")
const Text := preload("../core/text.gd")

const SEGMENT := 100

## The last segment each run numbered: a module that is closed and started again adds to no file of before.
static var _numbered: Dictionary[String, int] = {}

var items: Array[Dictionary] = []
var most := 1000

var _core: Core
var _ending: String
# What is not on the device yet.
var _unwritten: Array[Dictionary] = []
## The items of each segment that are not answered.
var _left: Dictionary[String, int] = {}
var _segment := ""
var _rows := 0
# Segments of other runs still to be read.
var _to_load: PackedStringArray = []


func _init(core: Core, database_id: String, queue_size: int) -> void:
	_core = core
	_ending = core.ending(database_id)
	most = maxi(queue_size, 1)


static func item(event: Dictionary, standard: bool, resolve: bool = false) -> Dictionary:
	return {"event": event, "standard": standard, "resolve": resolve, "text": "", "segment": ""}


## Those that had to go for it (AN-231).
func add(one: Dictionary) -> Array[Dictionary]:
	items.append(one)
	_unwritten.append(one)
	return _bound()


## Writes at most `count` of those that are not on the device. Whether some are left.
func write(count: int = 1 << 30) -> bool:
	while count > 0 and not _unwritten.is_empty():
		if _segment == "" or _rows >= SEGMENT:
			var run := _core.runs.id()
			_numbered[run] = _numbered.get(run, 0) + 1
			_rows = 0
			_segment = Store.key_of(Store.EVENTS, run, "%06d" % _numbered[run], _ending)
		var taken := _unwritten.slice(0, mini(mini(count, SEGMENT - _rows), _unwritten.size()))
		_unwritten = _unwritten.slice(taken.size())
		var added: Array[Dictionary] = []
		for one: Dictionary in taken:
			one["segment"] = _segment
			added.append(_row(one))
		_left[_segment] = _left.get(_segment, 0) + added.size()
		_rows += added.size()
		count -= added.size()
		_core.store.append(_segment, added)
	return not _unwritten.is_empty()


static func _row(one: Dictionary) -> Dictionary:
	var row := {"event": one["event"], "standard": one["standard"]}
	if one["resolve"]:
		row["resolve"] = true
	return row


## A row that changed is added again: of two of one event, the later counts.
func rewrite(one: Dictionary) -> void:
	one["text"] = ""
	var segment: String = one["segment"]
	if segment != "":
		_core.store.append(segment, [_row(one)] as Array[Dictionary])


## Answered or dropped: it leaves memory, and its segment once all of it did.
func remove(gone: Array[Dictionary]) -> void:
	# The IDs that leave each segment. An item is marked rather than looked for: a comparison reads the whole of it.
	var named: Dictionary[String, PackedStringArray] = {}
	for one: Dictionary in gone:
		if one.has("gone"):
			continue
		one["gone"] = true
		var segment: String = one["segment"]
		if _left.has(segment):
			var ids: PackedStringArray = named.get(segment, PackedStringArray())
			var event: Dictionary = one["event"]
			ids.append(str(event.get("eventId")))
			named[segment] = ids
	items = items.filter(_stays)
	_unwritten = _unwritten.filter(_stays)
	for segment: String in named:
		_left[segment] -= named[segment].size()
		if _left[segment] > 0:
			_core.store.append(segment, [{"gone": named[segment]}] as Array[Dictionary])
		else:
			_left.erase(segment)
			_core.store.remove(segment)
			if segment == _segment:
				_segment = ""


static func _stays(one: Dictionary) -> bool:
	return not one.has("gone")


func _bound() -> Array[Dictionary]:
	var gone: Array[Dictionary] = []
	var over := items.size() - most
	# The oldest events of the game first, standard ones last.
	for is_standard: bool in [false, true]:
		for one: Dictionary in items if gone.size() < over else []:
			if one["standard"] == is_standard:
				gone.append(one)
				if gone.size() == over:
					break
	if not gone.is_empty():
		remove(gone)
	return gone


## Segments that are free now (9.4): those another run left, and those this one wrote before the module was closed for
## another database.
func look_for_others() -> void:
	var tail := "-" + _ending
	for key: String in _core.store.keys(Store.EVENTS + "-"):
		if key.ends_with(tail) and not _left.has(key) and not _to_load.has(key) and _core.runs.is_free(key):
			_to_load.append(key)


func is_loading() -> bool:
	return not _to_load.is_empty()


## Reads one segment, in front of what this run tracked. Those that had to go for it.
func load_next() -> Array[Dictionary]:
	if _to_load.is_empty():
		return []
	var key := _to_load[0]
	_to_load.remove_at(0)
	# By their ID: a row written again replaces the one before. What a file holds may have been changed by anybody: the
	# server says what else is wrong with it.
	var found: Dictionary[String, Dictionary] = {}
	var gone: Array = []
	for row: Dictionary in _core.store.rows(key):
		if row.has("gone"):
			gone.append_array(Json.list_of(row, "gone"))
			continue
		var event := Json.dictionary_of(row, "event")
		var id := Text.normalize_uuid(Json.text_of(event, "eventId"))
		if id != "":
			var one := item(event, Json.yes_of(row, "standard"), Json.yes_of(row, "resolve"))
			one["segment"] = key
			one["old"] = true
			found[id] = one
	for id: Variant in gone:
		found.erase(str(id))
	if found.is_empty():
		_core.store.remove(key)
		return []
	_left[key] = found.size()
	# In front of what this start of the module tracked.
	var at := 0
	while at < items.size() and items[at].has("old"):
		at += 1
	for one: Dictionary in found.values():
		items.insert(at, one)
		at += 1
	return _bound()


## The store let a segment go to make room. Those that were in it.
func evicted(key: String) -> Array[Dictionary]:
	var gone: Array[Dictionary] = items.filter(func(one: Dictionary) -> bool: return one["segment"] == key)
	items = items.filter(func(one: Dictionary) -> bool: return one["segment"] != key)
	_left.erase(key)
	if key == _segment:
		_segment = ""
	return gone


## AN-225: the whole queue, of every run and every database: all of it is this player's.
func clear() -> void:
	items = []
	_unwritten = []
	_left = {}
	_segment = ""
	_to_load = []
