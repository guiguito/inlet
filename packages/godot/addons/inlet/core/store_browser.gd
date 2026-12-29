extends "store.gd"
## The store on the web: the page's `localStorage`, through the engine's bridge (GD-034). Godot copies `user://` whole into the
## browser while its loop runs, so that a tab erases what another wrote and a page that closes loses the last of it.
##
## A key is `inlet-godot:<project>:<key>`, since a store's page may hold many games. The browser writes an entry whole or not at
## all, so a value is one entry; rows are one entry for each time some were added, `<key>#<number>`, and none is written again.

const MOST_IN_A_BROWSER := 2 * 1024 * 1024

var _prefix: String
var _storage: JavaScriptObject
var _added: Dictionary[String, int] = {}


func _init(project: String) -> void:
	most = MOST_IN_A_BROWSER
	_prefix = "inlet-godot:%s:" % project
	var window := JavaScriptBridge.get_interface("window")
	if window == null:
		return
	# A page in another site's frame may be refused the property itself. The bridge then gives nothing.
	var storage: Variant = window["localStorage"]
	if storage is JavaScriptObject:
		_storage = storage
		_lasts = true


func _load(key: String) -> String:
	return _item(_prefix + key) if _storage != null else ""


func _save(key: String, text: String) -> bool:
	return _set_item(_prefix + key, text)


func _add(key: String, text: String) -> bool:
	if not _added.has(key):
		_added[key] = 0
		for name: String in _entries(key):
			_added[key] = maxi(_added[key], name.get_slice("#", 1).to_int())
	_added[key] += 1
	return _set_item("%s%s#%06d" % [_prefix, key, _added[key]], text)


func _lines(key: String) -> String:
	var text := ""
	for name: String in _entries(key):
		text += _item(_prefix + name)
	return text


func _delete(key: String) -> void:
	var names := _entries(key)
	if _exists_whole(key):
		names.append(key)
	for name: String in names:
		@warning_ignore("unsafe_method_access")
		_storage.removeItem(_prefix + name)


## The browser runs the tabs of one origin on one storage, but does not say who removed what: two may take the same.
func _claim(key: String) -> bool:
	var was_there := _exists(key)
	_delete(key)
	return was_there


func _list() -> Dictionary[String, int]:
	var found: Dictionary[String, int] = {}
	for name: String in _entries_of_the_game():
		var key := name.get_slice("#", 0)
		found[key] = found.get(key, 0) + _item(_prefix + name).length()
	return found


func _names() -> PackedStringArray:
	var found: Dictionary[String, bool] = {}
	for name: String in _entries_of_the_game():
		found[name.get_slice("#", 0)] = true
	return PackedStringArray(found.keys())


func _exists(key: String) -> bool:
	return _exists_whole(key) or not _entries(key).is_empty()


func _exists_whole(key: String) -> bool:
	return _storage != null and _item(_prefix + key) != ""


## The entries of the rows of a key, in their order.
func _entries(key: String) -> PackedStringArray:
	var found: PackedStringArray = []
	for name: String in _entries_of_the_game():
		if name.begins_with(key + "#"):
			found.append(name)
	found.sort()
	return found


## Every entry of this game, without its prefix.
func _entries_of_the_game() -> PackedStringArray:
	var found: PackedStringArray = []
	if _storage == null:
		return found
	var count: Variant = _storage["length"]
	if count is int or count is float:
		var last: int = count
		for at: int in last:
			@warning_ignore("unsafe_method_access")
			var name: Variant = _storage.key(at)
			if name is String:
				var full: String = name
				if full.begins_with(_prefix):
					found.append(full.trim_prefix(_prefix))
	return found


func _item(name: String) -> String:
	@warning_ignore("unsafe_method_access")
	var text: Variant = _storage.getItem(name)
	return text if text is String else ""


## Read again: the bridge does not say that the browser refused, for a full storage or a setting of the player's.
func _set_item(name: String, text: String) -> bool:
	if _storage == null:
		return false
	@warning_ignore("unsafe_method_access")
	_storage.setItem(name, text)
	_is_full = _item(name) != text
	return not _is_full
