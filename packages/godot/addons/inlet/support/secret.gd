extends RefCounted
## The secret of this device, which reads what was written here without a user token (SU-165, GD-082), bound to the user who was
## there, or to nobody. It is of who is there now, or it is not used. It is never said, logged nor put in a name.

const Json := preload("../core/json.gd")
const Store := preload("../core/store.gd")

## Followed by the ending of a database.
const KEY := "support-participant"

static var _secret_form := RegEx.create_from_string("\\Aisp_[A-Za-z0-9_-]{1,200}\\z")
static var _owner_form := RegEx.create_from_string("\\A[0-9a-f]{64}\\z")

## Off, it is of this run alone.
var is_kept := true
var _store: Store
var _key := ""
## `{secret, owner}` of this run alone, before whatever is on the device.
var _own := {}


func _init(store: Store) -> void:
	_store = store


## Of which database.
func open(ending: String, keeps: bool) -> void:
	var key := KEY + "-" + ending
	if key != _key:
		_own = {}
	_key = key
	is_kept = keeps
	if not keeps:
		_store.remove(_key)


## That of `owner`, a hash, or of nobody when it is empty; nothing when there is none. Read again each time: another window of the
## game may have written it, or forgotten it.
func of(owner: String) -> String:
	var held := _own if not _own.is_empty() else _stored(_key)
	if owner != "" and _own.is_empty() and held.get("owner") == "":
		# Written by another window where nobody is, since this person signed in here: theirs, or theirs would take its place.
		follow(owner)
		held = _stored(_key)
	return held["secret"] if held.get("owner") == owner else ""


## The one the server has just made. False when it is of this run alone.
func keep(secret: String, owner: String) -> bool:
	if not is_secret(secret):
		return false
	var stored := _stored(_key)
	# Another window has one: of somebody who is signed in there while nobody is here, or of the same person. Neither loses theirs.
	var is_beside: bool = not stored.is_empty() and stored["secret"] != secret and owner in ["", stored["owner"]]
	if is_beside or not is_kept:
		_own = {"secret": secret, "owner": owner}
		return false
	_own = {}
	_store.write(_key, {"secret": secret, "owner": owner}, true)
	return true


## One that ended, unless another took its place.
func drop(secret: String) -> void:
	if _own.get("secret") == secret:
		_own = {}
	if _stored(_key).get("secret") == secret:
		_store.remove(_key)


## Somebody signed in, or out when `owner` is empty: the first binds what is of nobody, and a sign-out ends what is bound. In every
## database, since the next person of this device may use another build.
func follow(owner: String) -> void:
	_own = _after(_own, owner)
	for key: String in _store.keys(KEY + "-"):
		var stored := _stored(key)
		var next := _after(stored, owner)
		if next.is_empty():
			# One that cannot be read goes with a sign-out, since it may be of who leaves, and is never given to who comes.
			if owner == "":
				_store.remove(key)
		elif next["owner"] != stored["owner"]:
			_store.write(key, next, true)


static func _after(held: Dictionary, owner: String) -> Dictionary:
	if held.is_empty() or held["owner"] == owner:
		return held
	if owner == "":
		return {}
	return {"secret": held["secret"], "owner": owner} if held["owner"] == "" else held


## In every database.
func forget() -> void:
	_own = {}
	for key: String in _store.keys(KEY + "-"):
		_store.remove(key)


static func is_secret(value: Variant) -> bool:
	return value is String and _secret_form.search(str(value)) != null


## As a stranger may have written it: whole, or none.
func _stored(key: String) -> Dictionary:
	var kept := _store.read(key)
	var owner := Json.text_of(kept, "owner")
	if not is_secret(kept.get("secret")) or not kept.get("owner") is String or (owner != "" and _owner_form.search(owner) == null):
		return {}
	return {"secret": kept["secret"], "owner": owner}
