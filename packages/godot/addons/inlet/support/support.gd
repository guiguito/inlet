class_name InletSupport
extends "res://addons/inlet/core/module.gd"
## `Inlet.support`: a player writes to the team, and reads its answers (GD-080 to GD-085, SU-160 to SU-168).
##
## One person at a time. `_person` is who is there now, and `_turn` counts how often that changed. Whatever waits for something
## remembers the turn it began in, and is worth nothing in another: its answer is dropped, its token too, and it touches no secret.
## A message carries whose it is, and is looked for by that.
##
## What a player reads and writes, their token and the secret of the device are in no message, signal or name.

const Context := preload("../core/context.gd")
const Outbox := preload("outbox.gd")
const Pacer := preload("../core/pacer.gd")
const Pictures := preload("../feedback/pictures.gd")
const Quiet := preload("../core/quiet.gd")
const Secret := preload("secret.gd")

const CAPABILITY := "support"
const LONGEST_TEXT := 10_000
const LONGEST_COMMENT := 1000
const MOST_IMAGES := 5
const LARGEST_IMAGE := 10 * 1024 * 1024
const IMAGE_TYPES: PackedStringArray = ["image/webp", "image/jpeg", "image/png"]
## What goes on the wire beside `messageId` and `attachmentIds` (section 9.1). The server refuses any other field.
const FIELDS: PackedStringArray = ["text", "subject", "email", "name", "context", "attributes", "user_id", "session_id", "installation_id"]
const OF_AN_OPENING: PackedStringArray = ["subject", "email", "name"]
## Refused messages, and conversations that are not there, kept to be shown as such.
const MOST_FAILED := 50
## An answer has 500 entries, and a conversation a bounded number: a server that always says `more` is broken.
const MOST_PAGES := 100
## Seconds between two looks at who listens (GD-080).
const LOOK_EVERY := 1.0
## Seconds, when the server does not say (SU-040).
const SHOWN_EVERY := 5
const LIST_EVERY := 60
## Seconds for which "nobody is signed in" from `get_user_token` is believed.
const NOBODY_FOR := 60.0
const LIST := "list"
## Where a `429` pauses, beside a conversation of which it is not known whether it is closed.
const OPENINGS := "conversations"
const MESSAGES := "messages"
const UPLOADS := "uploads"
const READS := "reads"
## Whose nobody is, once the module is closed.
const CLOSED := "closed"
## In `Answer.wait`: never again, or after a wait that grows. Otherwise seconds.
const FINAL := -2.0
const LATER := -1.0

## What `get_snapshot` gives is another. While something is connected, the list is asked for.
signal changed(snapshot: Dictionary)
## SU-168: `network`, `timeout`, `rate-limited`, `refused`, `not-found`, `capability-missing`, `token-unavailable` or `blocked`.
signal failed(reason: String, detail: Variant)

## Takes each message before it is queued, and gives it back, changed or not, or null to drop it. One that broke lets nothing leave, and
## the message is shown as failed (GD-013).
var before_send := Callable()
## Gives the user token of who is signed in, from the game's own backend, and may wait for it (GD-081). `false`: this user has none, and
## writes as the device. Anything else, null and an empty text included, is what a function that broke gives, and messages wait.
var get_user_token := Callable()
## Sent with the conversations of every person. `set_attributes` adds those of who is there now.
var attributes := {}

static var _address := RegEx.create_from_string(
	"\\A(?=.{1,254}\\z)[A-Za-z0-9_.!#$%&'*+/=?^`{|}~-]+@(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}\\p{M}-]{0,61}[\\p{L}\\p{N}\\p{M}])?\\.)+(?![0-9]+\\z)[\\p{L}\\p{N}](?:[\\p{L}\\p{N}\\p{M}-]{0,61}[\\p{L}\\p{N}\\p{M}])?\\z"
)
static var _token_form := RegEx.create_from_string("\\Aiut_([A-Za-z0-9_-]{1,4000})\\.[A-Za-z0-9_-]{1,200}\\z")

var _secret: Secret
var _outbox: Outbox
var _person := Person.new(CLOSED)
var _turn := 0
var _version := 0
var _may_write := false
var _is_leaving := false
## Which client this is, of those that `init` made.
var _client := 0
var _forgets := 0
var _dice := RandomNumberGenerator.new()
var _is_minimised := func() -> bool: return DisplayServer.window_get_mode() == DisplayServer.WINDOW_MODE_MINIMIZED
var _is_mobile := OS.has_feature("mobile")
## A phone put the game away.
var _is_away := false
## Every conversation a scene may hold, and those that are listened to, which are held here.
var _given: Array[WeakRef] = []
var _shown: Array[InletConversation] = []
var _is_telling := false
var _snapshot: Dictionary = {}
var _seen := -1
var _told: Dictionary = {}

# --- Of the person who is there, and dropped with them (`_reset`)
var _conversations: Array[Dictionary] = []
var _list_cursor := ""
var _is_loaded := false
var _held: Dictionary[String, Held] = {}
var _can_write := true
var _status := "idle"
var _own_attributes := {}
var _token: Token
var _asking: Asked
var _composing: Array[Composed] = []
## Images a message had to leave without (SU-041): `{id, at}`.
var _left_out: Array[Dictionary] = []
## Pictures not uploaded yet, or that may have to be again: `{bytes, media_type}`, or `{image}` while one is made to fit. In memory alone.
var _files: Dictionary[String, Dictionary] = {}
## Counts what this module changed by itself: a read that left before says nothing of it.
var _writes := 0
## Keys of our own whose conversation was opened, and what it is now.
var _opened: Dictionary[String, String] = {}
var _rating: Asked

# --- Reading (SU-167)
var _asks: Dictionary[String, Asked] = {}
## When each is asked for again, by the engine's clock.
var _due: Dictionary[String, float] = {}
var _shown_every := SHOWN_EVERY
var _list_every := LIST_EVERY
var _reading: Pacer
## A `429`, which nothing shortens.
var _reading_pause: Pacer
## The server refuses to be read: until something happens.
var _is_stopped := false

# --- Sending
var _is_sending := false
var _rest_number := 0
var _not_before := 0.0
var _sending: Pacer
## What the server asked for, which nothing shortens.
var _sending_pause: Pacer
var _pauses: Dictionary[String, Pacer] = {}
var _missing_until := 0.0
var _jobs: Array[Pictures.Apart] = []


class Person:
	extends RefCounted
	## The hash of their user ID, empty for nobody.
	var owner: String

	func _init(of: String) -> void:
		owner = of


class Held:
	extends RefCounted
	var conversation := {}
	var entries: Array[Dictionary] = []
	var cursor := ""
	var is_loaded := false
	var is_missing := false
	## The position the player saw, until the server knows; -1 for none.
	var read_to := -1
	## The last it took, as JSON.
	var attributes := "{}"


class Composed:
	extends RefCounted
	var picture: Outbox.Picture
	var by: InletConversation


class Token:
	extends RefCounted
	## Empty: there is none.
	var value := ""
	var since: PackedFloat64Array
	var lasts := INF
	## Two that serve nothing were given: none is asked for until something happens.
	var is_refused := false


## Something that several may wait for.
class Asked:
	extends RefCounted
	signal ended()
	var is_over := false
	var answer: Answer

	func end(with: Answer = null) -> void:
		answer = with
		is_over = true
		ended.emit()


## Of one request, or of what stands before it.
class Answer:
	extends RefCounted
	var is_ok := true
	var body: Variant = null
	## The person changed meanwhile, or the module closed: it is nobody's any more.
	var is_left := false
	var reason := ""
	var detail: Variant = null
	var code := ""
	var wait := FINAL
	## Said already.
	var is_quiet := false
	## The proof, of an answer of `_authorize`.
	var token := ""
	var secret := ""

	static func of(value: Variant) -> Answer:
		var answer := Answer.new()
		answer.body = value
		return answer

	static func no(why: String, what: Variant, seconds: float = FINAL, with_code: String = "") -> Answer:
		var answer := Answer.new()
		answer.is_ok = false
		answer.reason = why
		answer.detail = what
		answer.wait = seconds
		answer.code = with_code
		return answer

	static func left() -> Answer:
		var answer := Answer.no("not-found", "Its person is not there any more.")
		answer.is_left = true
		return answer


func _init(core: Core, name: StringName) -> void:
	super(core, name)
	_secret = Secret.new(core.store)
	_outbox = Outbox.new(core)
	# Started or not: whoever signs in or out meanwhile decides whose the secret and the messages of this device are.
	core.identity.user_changed.connect(_person_changed)
	core.identity.nobody_again.connect(_nobody_again)
	core.store.released.connect(_pass_what_waited)


func _defaults() -> Dictionary:
	return {"before_send": null, "get_user_token": null, "attributes": {}, "locale": "", "timeout": 20.0}


# --- What a project calls ---


## Writes a first message, and gives its conversation. `options`: `images`, as `add_image` takes them, `subject`, `email` and `name`.
func open_conversation(text: String, options: Dictionary = {}) -> InletConversation:
	if not _may(&"open_conversation"):
		return InletConversation.new(self, Text.uuid_v4(), Person.new(CLOSED))
	var conversation := _give(Text.uuid_v4())
	var said := {"text": text}
	for option: Variant in options:
		if OF_AN_OPENING.has(str(option)):
			if options[option] != null:
				said[str(option)] = str(options[option])
		elif str(option) != "images":
			_core.warn("open_conversation has no option %s." % str(option))
	var images: Variant = options.get("images")
	if images is Array:
		var list: Array = images
		for image: Variant in list:
			_add_image(conversation, image, true)
	elif images != null:
		_core.warn("the images of open_conversation are a list.")
	_write(conversation, said, true)
	return conversation


## One that the snapshot lists.
func conversation(id: String) -> InletConversation:
	if not _may(&"conversation"):
		return InletConversation.new(self, id, Person.new(CLOSED))
	return _give(_opened[id] if _opened.has(id) else id)


## `{conversations, unread, can_write, status}`, read-only, and the same until something changes. `status`: `idle`, `loading`, `ready`,
## `waiting-for-token` or `unavailable`. One that waits to be opened is there too, with the number 0.
func get_snapshot() -> Dictionary:
	if _seen != _version:
		_seen = _version
		var all := _waiting()
		all.append_array(_conversations)
		var unread := 0
		for one: Dictionary in all:
			unread += one["unread"]
		var now := {"conversations": all, "unread": unread, "can_write": _can_write, "status": _status}
		if _snapshot.is_empty() or now != _snapshot:
			InletConfig._freeze(now)
			_snapshot = now
	return _snapshot


## Asks now, for the list and what is shown. Coroutine: it ends when that is answered, or could not be.
func refresh() -> void:
	if not _may(&"refresh"):
		return
	await _until_the_first_frame()
	if not _is_started:
		return
	_send_now()
	var asked: Array[Asked] = [_ask(LIST)]
	for key: String in _shown_keys():
		asked.append(_ask(key))
	for one: Asked in asked:
		if not one.is_over:
			await one.ended


## Merged into those of who is there now, null removing one. They go when the person leaves.
func set_attributes(given: Dictionary) -> void:
	if _may(&"set_attributes"):
		_own_attributes.merge(given, true)


## SU-165: deletes the secret of this device and every message that waits on it, whichever person, database or window of the game they
## are of. It may be called before the module starts.
func forget() -> void:
	if not _core.is_on_main("support.forget"):
		return
	_forgets += 1
	_secret.forget()
	_outbox.forget()
	if _is_started:
		_person = Person.new(_person.owner)
		_composing.clear()
		_reset()


## Waits until what waits has left, cannot leave, or the time is over.
func flush(seconds: float = 5.0) -> void:
	if _may(&"flush"):
		await _core.within(seconds, _send_all)


# --- The module's life ---


func _start() -> void:
	_client += 1
	_is_away = false
	_is_sending = false
	_missing_until = 0.0
	_sending_pause = Pacer.new(_core.clock)
	if _options["before_send"] != null:
		before_send = _hook("before_send")
	if _options["get_user_token"] != null:
		get_user_token = _hook("get_user_token")
	var given := Json.dictionary_of(_options, "attributes")
	if not given.is_empty():
		attributes = given.duplicate()
	var ending := _ending()
	_outbox.open(ending)
	_secret.open(ending, Json.yes_of(_options, "keep_secret") or not OS.has_feature("web"))
	_person = Person.new(owner_of(_core.identity.current_user_id()))
	_own_attributes = {}
	_opened.clear()
	_reset()


## What is no function gives what one that broke does: nothing leaves, or no token comes.
func _hook(name: String) -> Callable:
	var given: Variant = _options[name]
	if given is Callable:
		return given
	_core.warn("%s of support is a function. What was given is none, so that nothing passes it." % name)
	return func(_any: Variant = null) -> Variant: return 0


func _first_frame() -> void:
	_may_write = true
	_pass_what_waited()
	_send_now()
	_look(_client)


func _runs_looked_at() -> void:
	if _may_write and _outbox.load(_person.owner):
		_changed()
		_go_on()


func _away(may_send: bool) -> void:
	_is_away = _is_mobile
	if may_send:
		_go_on()


func _back(_seconds: float) -> void:
	_is_away = false
	if _may_write:
		_send_now()


func _leave() -> void:
	_is_leaving = true
	_shown.clear()
	_finish_the_pictures()


## Whoever waits for one is let go, and no thread outlives the module.
func _finish_the_pictures() -> void:
	for job: Pictures.Apart in _jobs.duplicate():
		job.finish()


func _close() -> void:
	# Written, for who starts it again. Before the first frame the hooks are not there, and it waits in memory for that.
	if not _core.store.is_held:
		_pass_what_waited()
	_may_write = false
	_client += 1
	_person = Person.new(CLOSED)
	_finish_the_pictures()
	_composing.clear()
	_reset()
	_shown.clear()


## AN-225.
func _forget() -> void:
	_outbox.forget_installation()


func _send_all() -> void:
	await _until_the_first_frame()
	_send_now()
	while _is_started and not _is_leaving and (_is_sending or (_has_work() and _sending.is_open() and _sending_pause.is_open())):
		await _core.wait(0.05)


func _until_the_first_frame() -> void:
	while _is_started and not _may_write and not _is_leaving:
		await _core.wait(0.0)


func _ending() -> String:
	return _core.ending(str(_options["database_id"]))


# --- Who is there (SU-164, SU-165) ---


## Whose something is, as it is kept: never the ID itself.
static func owner_of(user_id: String) -> String:
	return "" if user_id == "" else _hash("user " + user_id)


static func _hash(value: String) -> String:
	return Text.sha256_hex("inlet-support:" + value)


## In the call that changed it.
func _person_changed(user_id: String) -> void:
	var owner := owner_of(user_id)
	_secret.follow(owner)
	if owner != "":
		_outbox.stamp(owner)
	if not _is_started:
		return
	if _person.owner == "" and owner != "":
		# Signing in: the same person goes on, with what they wrote (SU-033). Anything else is somebody else.
		_person.owner = owner
	else:
		_person = Person.new(owner)
		_own_attributes = {}
		_opened.clear()
	_reset()
	if _may_write:
		_outbox.load(owner)
		_send_now()


func _nobody_again() -> void:
	_secret.follow("")


## What is held of the person before, whoever comes next.
func _reset() -> void:
	_turn += 1
	_writes += 1
	_conversations = []
	_list_cursor = ""
	_is_loaded = false
	_held = {}
	_can_write = true
	_status = "idle"
	_token = null
	_asking = null
	_rating = null
	_left_out = []
	_composing = _composing.filter(func(one: Composed) -> bool: return _is_here(one.by))
	_outbox.keep_only(_person.owner, true)
	var kept := {}
	for one: Composed in _composing:
		kept[one.picture.id] = true
	for item: Outbox.Item in _outbox.items:
		for picture: Outbox.Picture in item.pictures:
			kept[picture.id] = true
	for id: String in _files.keys():
		if not kept.has(id):
			_files.erase(id)
	_asks = {}
	_due = {}
	_reading = Pacer.new(_core.clock)
	_reading_pause = Pacer.new(_core.clock)
	_sending = Pacer.new(_core.clock)
	_pauses = {}
	_is_stopped = false
	_changed()


## The secret is gone: its conversations cannot be read. What waits for one opens another (SU-168).
func _start_over() -> void:
	_conversations = []
	_list_cursor = ""
	_is_loaded = false
	_status = "idle"
	_held = {}
	_writes += 1
	_changed()


## Which device writes, for `Item.device`.
func _device() -> String:
	var secret := _secret.of(_person.owner)
	return "" if secret == "" else _hash(secret)


func _is_here(by: InletConversation) -> bool:
	return _is_started and by._person.owner == _person.owner


func _not_here() -> void:
	_report(Answer.no("not-found", "That conversation is of somebody who is not signed in now."))


## The user ID and the end of a token (FD-036), in seconds since 1970, read and not verified: only to compare the ID with the one that is
## set. Nothing when it is none.
static func _claims_of(token: String) -> Array:
	var found := _token_form.search(token)
	if found == null:
		return []
	var text := found.get_string(1).replace("-", "+").replace("_", "/")
	if text.length() % 4 == 1:
		return []
	var claims: Variant = Json.read(Text.utf8(Marshalls.base64_to_raw(text + "=".repeat((4 - text.length() % 4) % 4))))
	if not claims is Array:
		return []
	var list: Array = claims
	return [list[1], list[4]] if list.size() > 4 and list[1] is String and list[4] is int else []


## Who asks, for one request: a token, or an empty text when there is none to have. Not `is_ok` while there should be one and is not.
func _token_of(turn: int) -> Answer:
	if get_user_token.is_null() or _core.identity.current_user_id() == "":
		return Answer.of("")
	if _token != null:
		if _token.is_refused:
			var refused := Answer.no("token-unavailable", null, LATER)
			refused.is_quiet = true
			return refused
		if _core.clock.since(_token.since) < _token.lasts:
			return Answer.of(_token.value)
	var asking := _asking
	if asking == null:
		asking = Asked.new()
		_asking = asking
		_ask_for_token(turn, asking)
	# It may have come within the call.
	if not asking.is_over:
		await asking.ended
	return asking.answer if turn == _turn else Answer.left()


func _ask_for_token(turn: int, asking: Asked) -> void:
	var user := _core.identity.current_user_id()
	var answer: Answer
	for attempt: int in 2:
		var given: Variant = await _core.within(_timeout(), _call_for_token)
		if turn != _turn:
			answer = Answer.left()
			break
		var token := Token.new()
		token.since = _core.clock.moment()
		if given is bool and given == false:
			token.lasts = NOBODY_FOR
			_token = token
			answer = Answer.of("")
			break
		if not given is String or str(given) == "":
			answer = Answer.no("token-unavailable", "get_user_token gave no token.", LATER)
			break
		var claims := _claims_of(str(given))
		if claims.size() == 2 and claims[0] == user:
			# A minute before its end. One that ends sooner by this clock is a clock that is wrong: used until it is refused.
			var ends: int = claims[1]
			var left := ends - 60.0 - _core.clock.now() / 1000.0
			token.lasts = left if left > 0.0 else INF
			token.value = given
			_token = token
			answer = Answer.of(token.value)
			break
		answer = Answer.no("token-unavailable", "The token is not one of the user ID that is set.", LATER)
		if attempt == 0:
			_report(answer)
		else:
			token.is_refused = true
			_token = token
	if _asking == asking:
		_asking = null
	asking.end(answer)


## What the project's function gives, or null when it broke, as far as can be told.
func _call_for_token() -> Variant:
	_core.is_gone(get_user_token, "support get_user_token", "Messages wait")
	if not get_user_token.is_valid():
		return null
	Quiet.begin()
	var given: Variant = get_user_token.callv([])
	# One that takes an argument is not called, and gives the empty value of its kind.
	if Quiet.end() or (given is bool and get_user_token.get_argument_count() != 0):
		return null
	if given is Object:
		# A coroutine of GDScript. What comes of it is taken by its kind.
		var waited: Variant = await given
		return waited
	return given


# --- One request ---


func _timeout() -> float:
	var seconds: float = _options["timeout"]
	return seconds


func _path(rest: String) -> String:
	return "/v1/support-databases/%s/client%s" % [_options["database_id"], rest]


static func _path_of(key: String) -> String:
	return "/conversations" if key == LIST else "/conversations/" + key.uri_encode()


## What stands for the person: checked, and of this turn.
func _authorize(turn: int) -> Answer:
	if not await _core.health.lists(CAPABILITY):
		if turn != _turn:
			return Answer.left()
		if not _core.health.is_known():
			var left := _core.health.wait_left()
			return Answer.no("network", "Inlet did not say what it serves.", left if left > 0.0 else LATER)
		var is_told := _core.clock.ticks() < _missing_until
		if not is_told:
			_missing_until = _core.clock.ticks() + Core.Health.AGAIN
		var missing := Answer.no("capability-missing", null, maxf(_missing_until - _core.clock.ticks(), 1.0))
		missing.is_quiet = is_told
		return missing
	if turn != _turn:
		return Answer.left()
	var proof := await _token_of(turn)
	if turn != _turn:
		return Answer.left()
	if not proof.is_ok:
		return proof
	var answer := Answer.new()
	answer.token = proof.body
	answer.secret = _secret.of(_person.owner)
	return answer


## One request as the person of `turn`, and what the server said. A refusal of the proof is dealt with here: a secret that ended is
## dropped, a token is asked for once more. An answer that is `is_ok` may come in another turn.
func _call(turn: int, method: HTTPClient.Method, path: String, headers: Dictionary = {}, body: PackedByteArray = PackedByteArray(), is_large: bool = false) -> Answer:
	var is_again := false
	while true:
		var proof := await _authorize(turn)
		if not proof.is_ok:
			return proof
		# Nothing between here and the request may wait, or it could leave as somebody else's.
		if turn != _turn:
			return Answer.left()
		var answer := await _exchange(method, path, headers, body, proof, is_large)
		if answer.is_ok:
			# SU-033: both together were a claim. The conversations are the user's now.
			if proof.token != "" and proof.secret != "":
				_secret.drop(proof.secret)
			if turn == _turn and _status == "waiting-for-token":
				_set_status("ready" if _is_loaded else "loading")
			return answer
		if turn != _turn:
			return Answer.left()
		if answer.code == "participant_invalid" and proof.secret != "":
			_secret.drop(proof.secret)
			if proof.token != "":
				continue
			_start_over()
			return Answer.no("refused", answer.detail, 0.0)
		if answer.code == "user_token_invalid" and proof.token != "":
			if _token != null and _token.value == proof.token:
				_token = null
				if is_again:
					_token = Token.new()
					_token.is_refused = true
			if not is_again:
				is_again = true
				continue
			return Answer.no("token-unavailable", answer.detail, LATER)
		if answer.code == "user_token_required":
			# That there is none is not believed for a minute more. SU-034: somebody may still sign in.
			_token = null
			return Answer.no("token-unavailable", answer.detail, FINAL if get_user_token.is_null() else LATER)
		return answer
	return null


## Inlet refuses with a code of its own. A refusal without one is of something in front of it, says nothing of the message, and is no
## answer. But a 413: the same image would be too large each time, and hold back all that waits behind it.
func _exchange(method: HTTPClient.Method, path: String, more: Dictionary, body: PackedByteArray, proof: Answer, is_large: bool) -> Answer:
	var headers := more.duplicate()
	if proof.token != "":
		headers["Inlet-User-Token"] = proof.token
	if proof.secret != "":
		headers["Inlet-Participant"] = proof.secret
	var said := await _core.requests.send(method, _path(path), headers, body, _timeout() * (6.0 if is_large else 1.0))
	var status: int = said["status"]
	var retry_after: float = said["retry_after"]
	if status == 0:
		return Answer.no(str(said["reason"]), null, LATER)
	if status >= 200 and status < 300 and (status == 204 or said["body"] is Dictionary or (is_large and said["body"] is PackedByteArray)):
		return Answer.of(said["body"])
	var answered: Dictionary = said["body"] if said["body"] is Dictionary else {}
	var error := Json.dictionary_of(answered, "error")
	var code := Json.text_of(error, "code")
	var detail := {"status": status, "code": code, "details": error.get("details")}
	if status == 429:
		return Answer.no("rate-limited", detail, retry_after if retry_after > 0.0 else Pacer.PAUSE, code)
	if status < 400 or status >= 500 or (code == "" and status != 413):
		return Answer.no("network", detail, retry_after if status == 503 and retry_after > 0.0 else LATER, code)
	return Answer.no("blocked" if code == "support_blocked" else "not-found" if status == 404 else "refused", detail, FINAL, code)


## An answer that is not one, as from a network that answers for the server: asked again.
static func _malformed() -> Answer:
	return Answer.no("network", "The answer is not one of Inlet.", LATER)


## SU-031: the secret of the device that was just made. Never for somebody who came since.
func _keep_secret(turn: int, answer: Dictionary) -> void:
	if turn == _turn and Secret.is_secret(answer.get("participantSecret")):
		if not _secret.keep(str(answer["participantSecret"]), _person.owner) and _secret.is_kept:
			_core.say("Another window of the game has a secret of its own: that of this one is in memory, for this run.")


# --- Writing (SU-163) ---


func _mine() -> Array[Outbox.Item]:
	return _outbox.items.filter(func(item: Outbox.Item) -> bool: return item.owner == _person.owner)


static func _is_opened(conversation_id: String) -> bool:
	return conversation_id.begins_with("cnv_")


func _failure_of(item: Outbox.Item) -> String:
	if item.reason != "":
		return item.reason
	return "images-lost" if item.pictures.any(_is_lost) else ""


## Pictures are in memory alone: after a restart, or once their person left, those not uploaded are gone.
func _is_lost(picture: Outbox.Picture) -> bool:
	return not picture.is_left and picture.attachment_id == "" and not _files.has(picture.id)


func _state_of(picture: Outbox.Picture) -> String:
	if picture.is_left or _is_lost(picture):
		return "failed"
	return "uploading" if picture.attachment_id == "" else "uploaded"


func _is_uploading(picture: Outbox.Picture) -> bool:
	return _state_of(picture) == "uploading"


## The next to leave. What waits for its route holds back the rest of its conversation, and no other.
func _next() -> Outbox.Item:
	var waiting := {}
	for item: Outbox.Item in _mine():
		if _failure_of(item) != "" or item.is_raw() or waiting.has(item.conversation):
			continue
		if not _is_paused(_route_of(item)):
			return item
		waiting[item.conversation] = true
	return null


## An image being added, which leaves between two messages.
func _next_picture() -> Outbox.Picture:
	if not _is_paused(UPLOADS):
		for one: Composed in _composing:
			if _is_uploading(one.picture):
				return one.picture
	return null


func _next_read() -> String:
	if not _is_paused(READS):
		for key: String in _held:
			if _held[key].read_to >= 0:
				return key
	return ""


func _has_work() -> bool:
	return _next() != null or _next_picture() != null or _next_read() != ""


## Where it goes first. A message to a conversation that is closed counts as an opening (SU-013).
func _route_of(item: Outbox.Item) -> String:
	if item == null or item.pictures.any(_is_uploading):
		return UPLOADS
	var known := _known(item.conversation)
	if not _is_opened(item.conversation) or known.get("writable") == false:
		return OPENINGS
	return item.conversation if known.is_empty() else MESSAGES


func _is_paused(route: String) -> bool:
	return _pauses.has(route) and not _pauses[route].is_open()


func _send(by: InletConversation, text: String) -> void:
	if _is_here(by):
		_write(by, {"text": text}, false)
	else:
		_not_here()


## `is_opening`: from `open_conversation`, with images of its own.
func _write(by: InletConversation, said: Dictionary, is_opening: bool) -> void:
	var held := _held_or_null(by._at)
	var item := Outbox.Item.new()
	item.message_id = Text.uuid_v4()
	item.owner = _person.owner
	item.conversation = by._at
	item.at = _outbox.next_time()
	item.ending = _ending()
	if held != null and not held.entries.is_empty():
		item.after = held.entries[-1]["id"]
	elif not _is_opened(by._at):
		item.after = ""
	said["context"] = _context()
	if _options["identity"] == true:
		said["session_id"] = _core.identity.session_id(true)
		if _core.identity.current_user_id() != "":
			said["user_id"] = _core.identity.current_user_id()
	item.said = said
	item.own_attributes = _own_attributes.duplicate()
	for one: Composed in _composing.duplicate():
		if one.by == by:
			_composing.erase(one)
			# One added by hand was shown as failed before they sent. One given with an opening was not: that message fails.
			if is_opening or not one.picture.is_left:
				item.pictures.append(one.picture)
	_left_out = _left_out.filter(func(one: Dictionary) -> bool: return one["at"] != by._at)
	if _mine().filter(func(other: Outbox.Item) -> bool: return _failure_of(other) == "").size() >= Outbox.MOST:
		_fail(item, "Too many messages wait to be sent.")
	elif item.pictures.size() > MOST_IMAGES:
		_fail(item, "A message takes at most %d images." % MOST_IMAGES)
	elif item.pictures.any(func(one: Outbox.Picture) -> bool: return one.is_left):
		_fail(item, "")
	_outbox.items.append(item)
	if _may_write and item.reason == "":
		_pass(item)
	_changed()
	_send_now()


func _context() -> Dictionary:
	var app := {}
	for name: String in ["version", "build", "id"]:
		var value := Text.truncate(str(_core.common[name]).strip_edges(), 64)
		if value != "":
			app[name] = value
	var context := {"platform": Context.platform(), "os": Context.os(), "runtime": Context.runtime(), "app": app, "sdk": Context.sdk()}
	var locale := Text.bcp47(str(_options["locale"]))
	locale = locale if locale != "" else Context.locale()
	if locale != "":
		context["locale"] = locale
	return context


## It cannot leave, and is shown as such.
func _fail(item: Outbox.Item, why: String) -> void:
	item.body = {"text": str(item.said.get("text", item.body.get("text", "")))}
	item.said = {}
	item.reason = "refused"
	_finish(item)
	if why != "":
		_report(Answer.no("refused", why))


## Those written before the hooks were there (GD-004), also for a module that was closed since.
func _pass_what_waited() -> void:
	if _outbox.items.is_empty() and not _is_started:
		return
	if _is_started:
		_outbox.load(_person.owner)
	var last := 0
	for item: Outbox.Item in _outbox.items:
		last = maxi(last, 0 if item.is_raw() else item.at)
	for item: Outbox.Item in _outbox.items.duplicate():
		if item.is_raw():
			# After what an earlier run left, whatever the clock said then.
			last = maxi(item.at, last + 1)
			item.at = last
			_pass(item)
	_changed()


## Through `before_send`, once, and to the device. What it leaves in memory is of who is there now.
func _pass(item: Outbox.Item) -> void:
	var message := item.said
	var own := _fit_attributes(attributes.merged(item.own_attributes, true))
	var held := _held_or_null(item.conversation)
	if Json.write(own) != (held.attributes if held != null else "{}"):
		message["attributes"] = own
	var installation := _core.identity.installation_id_for(&"support") if message.has("session_id") else ""
	if installation != "":
		message["installation_id"] = installation
	var forgets := _forgets
	var given: Variant = message
	_core.is_gone(before_send, "support before_send")
	if not before_send.is_null():
		# A copy: what broke half-way changed nothing of what is shown.
		var answer := _core.answer_of(before_send, message.duplicate(true))
		if forgets != _forgets:
			return
		if answer.has("given") and answer["given"] == null:
			_core.say("before_send dropped a message.")
			for picture: Outbox.Picture in item.pictures:
				_files.erase(picture.id)
			_outbox.items.erase(item)
			return
		given = answer.get("given")
	_outbox.take_over(item.conversation)
	var wrong := _take_body(item, given)
	if wrong == "":
		item.said = {}
		item.had_token = _token != null and _token.value != ""
		item.device = _device() if item.owner == _person.owner else ""
		if not _outbox.add(item):
			wrong = "What before_send gave nests too deep."
	if wrong != "":
		_fail(item, wrong)
	if item.owner != _person.owner or item.ending != _ending() or not _is_started:
		_outbox.items.erase(item)
		for picture: Outbox.Picture in item.pictures:
			_files.erase(picture.id)


## What the server would refuse is said now, also to somebody who is offline. What is wrong, or nothing.
func _take_body(item: Outbox.Item, given: Variant) -> String:
	if not given is Dictionary:
		return "before_send broke, or gave no message."
	var message: Dictionary = given
	var body := {}
	for field: String in FIELDS:
		if message.get(field) != null:
			body[field] = message[field]
	var text: Variant = body.get("text")
	if not (text is String or text is StringName) or str(text).lstrip(Text.SPACES) == "" or Text.utf16_length(str(text)) > LONGEST_TEXT:
		return "The text is empty or too long."
	if body.has("email"):
		# SU-035: typed by the player, and it may be half of one. The server would refuse the whole message for it.
		body["email"] = str(body["email"]).strip_edges()
		if _address.search(str(body["email"])) == null:
			body.erase("email")
			_core.say("The address was left out: it cannot be one.")
	# GD-013: bounded again.
	for field: String in ["subject", "name"]:
		if body.has(field):
			body[field] = Text.truncate(str(body[field]), 200 if field == "subject" else 100)
	if body.has("attributes"):
		body["attributes"] = _fit_attributes(Json.dictionary_of(body, "attributes"))
	# As JSON reads it: what is queued is what is sent each time, whatever the project does with its objects.
	var read: Variant = Json.read(Json.write(body))
	if not read is Dictionary:
		return "What before_send gave nests too deep."
	item.body = Json.camel(read, ["attributes"])
	return ""


## Section 9.1, bounded as Remote Config bounds them: one that the server refuses would take the message with it.
func _fit_attributes(all: Dictionary) -> Dictionary:
	var fitted := {}
	for name: Variant in all:
		var value: Variant = str(all[name]) if all[name] is StringName else all[name]
		if value == null:
			continue
		if not (name is String or name is StringName) or InletConfig._attribute_key.search(str(name)) == null or not InletConfig._is_attribute(value) or fitted.size() >= InletConfig.MOST_ATTRIBUTES:
			_core.say("An attribute was left out: a key is a letter, then up to 39 letters, digits or underscores; a value a boolean, a number or up to 256 characters; and there are at most 20.")
		else:
			fitted[str(name)] = value
	return fitted


## Something happened: no wait but the server's own stands in the way.
func _send_now() -> void:
	if not _is_started:
		return
	_is_stopped = false
	_core.health.hurry()
	if _token != null and _token.is_refused:
		_token = null
	_sending.answered()
	if not _reading.is_open():
		_reading.answered()
		_due = {}
	_go_on()


## One thing, then the next after a rest, by a timer: a game that ends leaves no loop behind.
func _go_on() -> void:
	if _is_sending or not _may_write or _is_leaving or not _is_started:
		return
	var item := _next()
	var picture := _next_picture() if item == null else null
	var read := _next_read() if item == null and picture == null else ""
	var now := _core.clock.ticks()
	if item == null and picture == null and read == "":
		var soonest := INF
		for route: String in _pauses:
			if not _pauses[route].is_open():
				soonest = minf(soonest, _pauses[route].seconds_left())
		if soonest < INF:
			_rest(soonest)
		return
	var wait := maxf(maxf(_sending.seconds_left(), _sending_pause.seconds_left()), _not_before - now)
	if wait > 0.0:
		_rest(wait)
		return
	_is_sending = true
	var client := _client
	var turn := _turn
	var answer: Answer
	if item != null:
		answer = await _deliver(turn, item)
	elif picture != null:
		answer = await _upload(turn, picture)
	else:
		answer = await _say_read(turn, read)
	if client != _client:
		return
	_is_sending = false
	_not_before = _core.clock.ticks() + Pacer.BETWEEN
	if turn == _turn:
		if answer.is_ok:
			_sending.answered()
		elif not answer.is_left:
			if answer.reason == "rate-limited":
				_pause(READS if read != "" else _route_of(item), answer.wait)
			elif answer.wait > 0.0:
				_sending_pause.paused(answer.wait)
			elif answer.wait != 0.0:
				_sending.failed()
			_set_status_by(answer)
			_report(answer)
	_go_on()


func _rest(seconds: float) -> void:
	_rest_number += 1
	_core.after(seconds, _rested.bind(_rest_number))


func _rested(number: int) -> void:
	if number == _rest_number:
		_go_on()


func _pause(route: String, seconds: float) -> void:
	if not _pauses.has(route):
		_pauses[route] = Pacer.new(_core.clock)
	_pauses[route].paused(seconds)


## One attempt at a message. `is_ok` when it was answered, whatever the answer; else it is to be tried again.
func _deliver(turn: int, item: Outbox.Item) -> Answer:
	if not _outbox.claim(item):
		# Another window has it, or was told to forget. What that one left all the same is looked for in a moment.
		_core.after(LOOK_EVERY, _runs_looked_at)
		_changed()
		return Answer.new()
	for picture: Outbox.Picture in item.pictures:
		if _is_uploading(picture):
			var uploaded := await _upload(turn, picture)
			if not uploaded.is_ok:
				return uploaded
			if turn != _turn:
				return Answer.left()
	if _failure_of(item) != "":
		return Answer.new()
	var proof := await _authorize(turn)
	if not proof.is_ok:
		return proof
	# The device it leaves with.
	var by := _device()
	# Whoever it was written as cannot prove it any more: their secret went when they left.
	if proof.token == "" and proof.secret == "" and _is_opened(item.conversation):
		_move(item.conversation, Text.uuid_v4())
	var is_opening := not _is_opened(item.conversation)
	var body := {"messageId": item.message_id}
	for field: String in item.body:
		if is_opening or not OF_AN_OPENING.has(field):
			body[field] = item.body[field]
	var ids: Array[String] = []
	for picture: Outbox.Picture in item.pictures:
		if not picture.is_left:
			ids.append(picture.attachment_id)
	if not ids.is_empty():
		body["attachmentIds"] = ids
	var path := _path_of(LIST) if is_opening else _path_of(item.conversation) + "/messages"
	var answer := await _call(turn, HTTPClient.METHOD_POST, path, {}, Json.write(body).to_utf8_buffer())
	if answer.is_ok:
		var written: Dictionary = answer.body if answer.body is Dictionary else {}
		var conversation := conversation_of(written.get("conversation"))
		var entry := entry_of(written.get("entry"))
		if conversation.is_empty() or entry.is_empty():
			return _malformed()
		_delivered(turn, item, written, conversation, entry)
		return answer
	if answer.is_left or answer.wait != FINAL:
		return answer
	match answer.code:
		"attachment_not_found":
			# The hour is over, or the device that had uploaded them is gone.
			for picture: Outbox.Picture in item.pictures:
				picture.attachment_id = ""
			if item.was_again:
				_refuse(item, answer)
			item.was_again = true
			_outbox.save(item)
		"conversation_not_found" when is_opening:
			# What it had opened was erased since. Sent as a new one, it would bring that back (SU-142).
			_report(answer)
			_outbox.remove(item)
		"conversation_not_found" when not item.had_token and (item.device == "" or item.device != by):
			# It was of another device: one that is there now, as when two are claimed one after the other, or that is no more (SU-168).
			if item.device == "" or item.device != _device():
				_move(item.conversation, Text.uuid_v4())
		_:
			_refuse(item, answer)
	_changed()
	return Answer.new()


## It will not be sent: it is off the device, its pictures are not needed, and the latest that failed are enough.
func _finish(item: Outbox.Item) -> void:
	_outbox.settle(item)
	for picture: Outbox.Picture in item.pictures:
		_files.erase(picture.id)
	var finished := _outbox.items.filter(func(one: Outbox.Item) -> bool: return one.reason != "")
	if finished.size() > MOST_FAILED:
		_outbox.items.erase(finished[0])


func _refuse(item: Outbox.Item, answer: Answer) -> void:
	item.reason = answer.reason
	_finish(item)
	if answer.reason == "blocked":
		_can_write = false
	_report(answer)


func _delivered(turn: int, item: Outbox.Item, written: Dictionary, conversation: Dictionary, entry: Dictionary) -> void:
	var is_forgotten := not _core.store.has(item.key)
	if turn != _turn or is_forgotten:
		# Stored, and not to be sent again. But with a secret that is dropped it could not be read: sent again, it is given another. One that
		# was forgotten meanwhile, here or in another window, is no more.
		if not is_forgotten and Secret.is_secret(written.get("participantSecret")):
			return
		_outbox.remove(item)
		if not is_forgotten:
			_move(item.conversation, str(conversation["id"]))
		_writes += 1
		_due.clear()
		_changed()
		return
	_keep_secret(turn, written)
	_writes += 1
	var id: String = conversation["id"]
	if id != item.conversation:
		var from := item.conversation
		_move(from, id)
		# Merged since. One that is continued stays, and can be read.
		if Json.text_of(written, "continues") == "":
			_gone(from)
	var held := _held_of(id)
	held.entries = _joined(held.entries, [entry])
	if item.body.has("attributes"):
		held.attributes = Json.write(item.body["attributes"])
	# The first of a conversation is all there is to it.
	held.is_loaded = held.is_loaded or entry["position"] == 1
	var is_later := false
	for other: Outbox.Item in _mine():
		if other == item:
			is_later = true
		elif other.conversation == id:
			# What was written while it was being opened is of this device too, and stands after it, should it fail.
			if other.device == "":
				other.device = _device()
			if is_later:
				other.after = entry["id"]
			_outbox.save(other)
	_put(conversation, true)
	_outbox.remove(item)
	var kept := {}
	for attachment: Dictionary in entry["attachments"]:
		kept[attachment["id"]] = true
	var missing: Array[String] = []
	for picture: Outbox.Picture in item.pictures:
		_files.erase(picture.id)
		if picture.is_left or not kept.has(picture.attachment_id):
			missing.append(picture.id)
			_left_out.append({"id": picture.id, "at": id})
	if not missing.is_empty():
		# SU-041: a conversation that is held keeps no image, and the server says nothing else of it.
		_report(Answer.no("rate-limited", {"conversation_id": id, "message_id": item.message_id, "images": missing}))
	_changed()


# --- Pictures ---


func _add_image(by: InletConversation, source: Variant, is_opening: bool) -> String:
	var picture := Outbox.Picture.new()
	picture.id = Text.uuid_v4()
	if not _is_here(by):
		_not_here()
		return picture.id
	var file := _file_of(source)
	if file.has("wrong"):
		picture.is_left = true
		_report(Answer.no("refused", file["wrong"]))
	else:
		picture.name = file.get("name", "image")
		_files[picture.id] = file
	var composed := Composed.new()
	composed.picture = picture
	composed.by = by
	_composing.append(composed)
	if file.has("image"):
		file["made"] = Asked.new()
		_make_fit(file)
	if not is_opening:
		_changed()
		_send_now()
	return picture.id


## `{image}`, or `{bytes, media_type}`, with a `name` when it has one; or `{wrong}`, before any request.
static func _file_of(source: Variant) -> Dictionary:
	var wrong := {"wrong": "An image is an Image, a Texture2D, the bytes of a PNG, JPEG or WebP picture, or the path of one, of at most 10 MB."}
	if typeof(source) == TYPE_OBJECT:
		if not is_instance_valid(source):
			return wrong
		var image: Image = null
		if source is Texture2D:
			var texture: Texture2D = source
			image = texture.get_image()
		elif source is Image:
			image = source
		return wrong if image == null or image.is_empty() else {"image": image}
	var bytes := PackedByteArray()
	var found := {}
	if source is PackedByteArray:
		bytes = source
	elif source is String:
		var path: String = source
		var file := FileAccess.open(path, FileAccess.READ)
		if file == null or file.get_length() > LARGEST_IMAGE:
			return wrong
		bytes = file.get_buffer(file.get_length())
		found["name"] = path.get_file()
	var type := Pictures.sniff(bytes)
	if type == "" or bytes.size() > LARGEST_IMAGE:
		return wrong
	return found.merged({"bytes": bytes, "media_type": type})


func _make_fit(file: Dictionary) -> void:
	var image: Image = file["image"]
	var made: Dictionary = await Pictures.fit_apart(image, IMAGE_TYPES, LARGEST_IMAGE, _jobs)
	file.erase("image")
	if made["ok"]:
		file.merge({"bytes": made["bytes"], "media_type": made["media_type"]})
	var asked: Asked = file["made"]
	asked.end()


func _upload(turn: int, picture: Outbox.Picture) -> Answer:
	var file: Dictionary = _files[picture.id]
	if file.has("image"):
		var made: Asked = file["made"]
		await made.ended
		if turn != _turn or _is_leaving:
			return Answer.left()
		# Taken back meanwhile.
		if not _files.has(picture.id):
			return Answer.new()
	var answer := Answer.no("refused", "That picture cannot be made to fit.")
	if file.has("bytes"):
		var form := Core.Requests.multipart({}, {"name": "file", "filename": picture.name, "media_type": file["media_type"], "bytes": file["bytes"]})
		var headers: Dictionary = form["headers"]
		var body: PackedByteArray = form["body"]
		answer = await _call(turn, HTTPClient.METHOD_POST, "/uploads", headers, body, true)
	if turn != _turn or answer.is_left:
		return Answer.left()
	if answer.is_ok:
		var given: Dictionary = answer.body if answer.body is Dictionary else {}
		var id := Json.text_of(Json.dictionary_of(given, "attachment"), "id")
		if id == "":
			return _malformed()
		_keep_secret(turn, given)
		picture.attachment_id = id
	else:
		var is_limited := answer.reason == "rate-limited"
		# A person with a token has their own limit alone, and it ends. Without one the text can still be sent (SU-041), and `_delivered` says
		# that the picture could not. One that is refused: a message does not leave without what it was to show.
		if (_token != null and _token.value != "") if is_limited else answer.wait != FINAL:
			return answer
		picture.is_left = true
	# The message that has it now: it may have been sent while the picture was on its way.
	for item: Outbox.Item in _outbox.items:
		if item.pictures.has(picture):
			if picture.is_left and answer.reason != "rate-limited":
				_refuse(item, answer)
			_outbox.save(item)
			_changed()
			return Answer.new()
	if picture.is_left:
		_report(answer)
	_changed()
	return Answer.new()


func _remove_image(by: InletConversation, id: String) -> void:
	_left_out = _left_out.filter(func(one: Dictionary) -> bool: return one["id"] != id)
	for one: Composed in _composing:
		if one.picture.id == id and one.by == by:
			_composing.erase(one)
			_files.erase(id)
			if one.picture.attachment_id != "":
				# Best effort: one that no message takes is deleted within the hour.
				_call(_turn, HTTPClient.METHOD_DELETE, "/uploads/" + one.picture.attachment_id.uri_encode())
			break
	_changed()


## SU-081: asked for as whoever is there now.
func _load_image(by: InletConversation, id: String) -> Dictionary:
	var turn := _turn
	var held := _held_or_null(by._at) if _is_here(by) else null
	var file := {}
	for entry: Dictionary in held.entries if held != null else []:
		for one: Dictionary in entry["attachments"]:
			if one["id"] == id:
				file = one
	var answer := Answer.left()
	if not file.is_empty():
		answer = await _call(turn, HTTPClient.METHOD_GET, "/attachments/" + id.uri_encode(), {}, PackedByteArray(), true)
	if answer.is_ok and not answer.body is PackedByteArray:
		answer = _malformed()
	if turn != _turn or not answer.is_ok:
		return {"ok": false, "reason": answer.reason if turn == _turn else "not-found"}
	var bytes: PackedByteArray = answer.body
	# What the server made a picture of is a WebP. Any other is a file, whatever its bytes begin with.
	if file["width"] == 0 or Pictures.sniff(bytes) != "image/webp" or not _is_of_a_size(bytes):
		return {"ok": true, "value": bytes}
	var image: Image = await _decoded(bytes)
	if turn != _turn:
		return {"ok": false, "reason": "not-found"}
	return {"ok": true, "value": bytes if image == null else ImageTexture.create_from_image(image)}


## Whether a WebP says that it has no more pixels than the platform takes: a few bytes may ask for a gigabyte.
static func _is_of_a_size(bytes: PackedByteArray) -> bool:
	if bytes.size() < 30:
		return false
	match bytes.slice(12, 16).get_string_from_ascii():
		"VP8X":
			return ((bytes.decode_u32(24) & 0xFFFFFF) + 1) * ((bytes.decode_u32(26) >> 8) + 1) <= Pictures.MOST_PIXELS
		"VP8L":
			var both := bytes.decode_u32(21)
			return ((both & 0x3FFF) + 1) * ((both >> 14 & 0x3FFF) + 1) <= Pictures.MOST_PIXELS
	return (bytes.decode_u16(26) & 0x3FFF) * (bytes.decode_u16(28) & 0x3FFF) <= Pictures.MOST_PIXELS


## On a thread where there are threads: a large picture takes many frames' time. Null when it is none after all.
func _decoded(bytes: PackedByteArray) -> Image:
	if OS.has_feature("web") and not OS.has_feature("threads"):
		return _decode(bytes)
	var job := Pictures.Apart.new()
	job.fitting = func(_image: Image, _types: PackedStringArray, _most: int) -> Dictionary: return {"image": _decode(bytes)}
	job.thread = Thread.new()
	if job.thread.start(job.work.bind(null, PackedStringArray(), 0)) != OK:
		return _decode(bytes)
	_jobs.append(job)
	await job.ended
	_jobs.erase(job)
	return job.result.get("image")


static func _decode(bytes: PackedByteArray) -> Image:
	var image := Image.new()
	# What the engine says of a broken one is no error of the game.
	Quiet.begin()
	var result := image.load_webp_from_buffer(bytes)
	Quiet.end()
	return image if result == OK and not image.is_empty() else null


func _discard(by: InletConversation, message_id: String) -> void:
	for item: Outbox.Item in _mine() if _is_here(by) else []:
		if item.message_id == message_id and item.conversation == by._at and _failure_of(item) != "":
			for picture: Outbox.Picture in item.pictures:
				_files.erase(picture.id)
			_outbox.remove(item)
			_changed()
			return


# --- Read, and rated ---


func _mark_read(by: InletConversation) -> void:
	var held := _held_or_null(by._at) if _is_here(by) else null
	if held == null or held.conversation.is_empty() or held.entries.is_empty() or held.conversation["unread"] == 0:
		return
	held.read_to = held.entries[-1]["position"]
	_writes += 1
	_put(held.conversation.merged({"unread": 0}, true))
	_changed()
	_go_on()


## Until the server knows: the team sees that a reply was read.
func _say_read(turn: int, key: String) -> Answer:
	var held := _held[key]
	var read_to := held.read_to
	var answer := await _call(turn, HTTPClient.METHOD_POST, _path_of(key) + "/read", {}, Json.write({"position": read_to}).to_utf8_buffer())
	if turn != _turn or (not answer.is_ok and answer.wait != FINAL):
		return answer
	if not answer.is_ok:
		_report(answer)
	if held.read_to == read_to:
		held.read_to = -1
	_writes += 1
	return Answer.new()


## SU-125. About the solution that was shown when it was pressed: the server takes it for no other. One leaves after the other, or an
## earlier press could win.
func _rate(by: InletConversation, answer: String, comment: Variant) -> Dictionary:
	var turn := _turn
	var key := by._at
	var asked := Json.dictionary_of(_known(key), "rating") if _is_here(by) else {}
	var before := _rating
	var mine := Asked.new()
	_rating = mine
	if before != null and not before.is_over:
		await before.ended
	var result := Answer.left()
	if turn == _turn and _is_here(by):
		result = Answer.no("refused", "Nothing is asked, or that is no answer.")
		if Json.yes_of(asked, "can_rate") and answer in ["yes", "no"] and (comment == null or (comment is String and Text.utf16_length(str(comment)) <= LONGEST_COMMENT)):
			var body := {"solution": asked["solution"], "answer": answer}
			if comment != null:
				body["comment"] = comment
			result = await _call(turn, HTTPClient.METHOD_POST, _path_of(key) + "/rating", {}, Json.write(body).to_utf8_buffer())
			if turn != _turn:
				result = Answer.left()
			elif result.is_ok:
				var given: Dictionary = result.body if result.body is Dictionary else {}
				var rated := conversation_of(given.get("conversation"))
				if rated.is_empty():
					result = _malformed()
				else:
					_writes += 1
					if rated["id"] != key:
						_move(key, str(rated["id"]))
						_gone(key)
					_put(rated)
					_changed()
			elif result.code != "":
				# Another solution came, or it is too late: what is asked now is to be shown.
				_due.erase(key)
				_due.erase(LIST)
	mine.end()
	if result.is_ok:
		return {"ok": true}
	_report(result)
	return {"ok": false, "reason": result.reason}


# --- Reading (SU-040, SU-167) ---


func _give(at: String) -> InletConversation:
	var one := InletConversation.new(self, at, _person)
	_given.append(weakref(one))
	# Until the next look, for a scene that connects and keeps no more than that.
	_shown.append(one)
	return one


## Those that something is connected to. The others are the scenes' alone to keep.
func _listened() -> Array[InletConversation]:
	var found: Array[InletConversation] = []
	var alive: Array[WeakRef] = []
	for one: WeakRef in _given:
		var held: InletConversation = one.get_ref()
		if held != null:
			alive.append(one)
			if held.changed.has_connections():
				found.append(held)
	_given = alive
	return found


func _shown_keys() -> PackedStringArray:
	var keys: PackedStringArray = []
	for one: InletConversation in _listened():
		if _is_here(one) and _is_opened(one._at) and not keys.has(one._at):
			keys.append(one._at)
	return keys


## Each second: who listens, and what is due for them. By a timer, so that a scene that is freed ends it by itself.
func _look(client: int) -> void:
	if client != _client or not _is_started or _is_leaving:
		return
	_core.after(LOOK_EVERY, _look.bind(client))
	_shown = _listened()
	if not _can_ask() and (_is_loaded or not _held.is_empty()):
		# Another window was told to forget: nothing of it is shown here either.
		_start_over()
	if _is_away or _is_stopped or _is_minimised.call() == true or not _can_ask():
		return
	var keys := _shown_keys()
	if changed.has_connections() and (not _is_loaded or _conversations.any(func(one: Dictionary) -> bool: return one["state"] != "solved")):
		keys.append(LIST)
	for key: String in keys:
		if not _asks.has(key) and _core.clock.ticks() >= _due.get(key, 0.0) and _reading.is_open() and not (_held.has(key) and _held[key].is_missing):
			_ask(key)


## Whether there may be something to read. The key alone reads nothing.
func _can_ask() -> bool:
	return _secret.of(_person.owner) != "" or (not get_user_token.is_null() and _core.identity.current_user_id() != "")


## Asks for the list or a conversation, or joins who does.
func _ask(key: String) -> Asked:
	if not _asks.has(key):
		_asks[key] = Asked.new()
		_read_and_end(key, _asks[key])
		# It may have ended in the call.
		if not _asks.has(key):
			var over := Asked.new()
			over.end()
			return over
	return _asks[key]


func _read_and_end(key: String, asked: Asked) -> void:
	await _read(key)
	if _asks.get(key) == asked:
		_asks.erase(key)
		# The next wait counts from the answer, or from when none came.
		_due[key] = _core.clock.ticks() + (_list_every if key == LIST else _shown_every) * _dice.randf_range(0.9, 1.1)
	asked.end()


func _read(key: String) -> void:
	var turn := _turn
	if _is_stopped or not _can_ask() or not _reading_pause.is_open():
		return
	# Not each time a minute has passed and there is still nobody.
	if _status == "idle" and (_token == null or _token.value != ""):
		_set_status("loading")
	var answer := await _authorize(turn)
	if answer.is_ok and answer.token == "" and answer.secret == "":
		_set_status("idle")
		return
	if answer.is_ok:
		for one: String in _held.keys():
			if answer.is_ok and turn == _turn and _held.has(one) and _held[one].read_to >= 0:
				answer = await _say_read(turn, one)
	if answer.is_ok:
		if key == LIST:
			answer = await _read_list(turn)
		else:
			answer = await _read_conversation(turn, key)
	if turn != _turn or answer.is_left:
		return
	if answer.is_ok:
		_reading.answered()
		return
	if key != LIST and answer.code == "conversation_not_found":
		_gone(key)
		_held_of(key).is_missing = true
		# Whoever asks for IDs of their own invention must not fill the memory.
		var missing := _held.keys().filter(func(one: String) -> bool: return _held[one].is_missing)
		if missing.size() > MOST_FAILED:
			_held.erase(missing[0])
		_changed()
	else:
		_is_stopped = answer.wait == FINAL
		if answer.wait > 0.0:
			_reading_pause.paused(answer.wait)
		_reading.failed()
		if _is_stopped:
			_set_status("unavailable")
		else:
			_set_status_by(answer)
		if answer.wait == 0.0:
			_send_now()
	_report(answer)


## One read, again while this module changed something meanwhile: what it left with is older.
func _get_since(turn: int, key: String) -> Answer:
	while true:
		var writes := _writes
		var held := _held_or_null(key)
		var cursor := _list_cursor if key == LIST else held.cursor if held != null else ""
		var answer := await _call(turn, HTTPClient.METHOD_GET, _path_of(key) + ("" if cursor == "" else "?cursor=" + cursor.uri_encode()))
		if turn != _turn:
			return Answer.left()
		if not answer.is_ok:
			return answer
		if not answer.body is Dictionary:
			return _malformed()
		var body: Dictionary = answer.body
		var polls := Json.dictionary_of(body, "polls")
		_shown_every = Json.whole_of(polls, "shownSeconds") if Json.whole_of(polls, "shownSeconds") >= 1 else SHOWN_EVERY
		_list_every = Json.whole_of(polls, "foregroundSeconds") if Json.whole_of(polls, "foregroundSeconds") >= 1 else LIST_EVERY
		if writes == _writes:
			return answer
	return null


func _read_list(turn: int) -> Answer:
	var answer := await _get_since(turn, LIST)
	if not answer.is_ok:
		return answer
	var body: Dictionary = answer.body
	if not Json.yes_of(body, "notModified"):
		var listed: Array[Dictionary] = []
		for one: Variant in Json.list_of(body, "conversations"):
			listed.append(conversation_of(one))
		if not body.get("conversations") is Array or listed.has({}) or not body.get("cursor") is String:
			return _malformed()
		_list_cursor = body["cursor"]
		_can_write = Json.yes_of(body, "canWrite") or not body.get("canWrite") is bool
		_conversations = listed
		for one: Dictionary in listed:
			var held := _held_or_null(str(one["id"]))
			if held != null:
				held.conversation = one
	_is_loaded = true
	_status = "ready"
	_changed()
	return answer


func _read_conversation(turn: int, asked: String) -> Answer:
	var key := asked
	for _page: int in MOST_PAGES:
		var answer := await _get_since(turn, key)
		if not answer.is_ok:
			return answer
		var body: Dictionary = answer.body
		if Json.yes_of(body, "notModified"):
			return answer
		var conversation := conversation_of(body.get("conversation"))
		var entries: Array[Dictionary] = []
		for one: Variant in Json.list_of(body, "entries"):
			entries.append(entry_of(one))
		if conversation.is_empty() or not body.get("entries") is Array or entries.has({}) or not body.get("cursor") is String:
			return _malformed()
		if conversation["id"] != key:
			_move(key, str(conversation["id"]))
			_gone(key)
			key = conversation["id"]
		var held := _held_of(key)
		var is_same_place: bool = held.cursor == body["cursor"]
		held.entries = entries if Json.yes_of(body, "restart") else _joined(held.entries, entries)
		held.cursor = body["cursor"]
		held.is_loaded = true
		_put(conversation)
		_changed()
		if not Json.yes_of(body, "more") or is_same_place:
			break
	return Answer.new()


# --- What is held ---


func _held_or_null(key: String) -> Held:
	return _held[key] if _held.has(key) else null


func _held_of(key: String) -> Held:
	if not _held.has(key):
		_held[key] = Held.new()
	return _held[key]


func _known(key: String) -> Dictionary:
	if _held.has(key) and not _held[key].conversation.is_empty():
		return _held[key].conversation
	for one: Dictionary in _conversations:
		if one["id"] == key:
			return one
	return {}


## `is_first`: it was just written to, and the list is by that.
func _put(conversation: Dictionary, is_first: bool = false) -> void:
	var id: String = conversation["id"]
	if _held.has(id):
		_held[id].conversation = conversation
	for at: int in _conversations.size():
		if _conversations[at]["id"] == id:
			if not is_first:
				_conversations[at] = conversation
				return
			_conversations.remove_at(at)
			break
	_conversations.push_front(conversation)


func _gone(key: String) -> void:
	_held.erase(key)
	_conversations = _conversations.filter(func(one: Dictionary) -> bool: return one["id"] != key)


## What waits for `from`, and whoever shows it, goes on with `to`.
func _move(from: String, to: String) -> void:
	if from == to:
		return
	for one: WeakRef in _given:
		var held: InletConversation = one.get_ref()
		if held != null and held._at == from:
			held._at = to
	for key: String in _opened:
		if _opened[key] == from:
			_opened[key] = to
	if not _is_opened(from):
		_opened[from] = to
		_outbox.follow(from, to)
	for item: Outbox.Item in _outbox.items:
		if item.conversation == from:
			item.conversation = to
			if not _is_opened(to):
				item.device = ""
				item.had_token = false
			_outbox.save(item)


static func _joined(entries: Array[Dictionary], more: Array[Dictionary]) -> Array[Dictionary]:
	var known := {}
	for one: Dictionary in entries:
		known[one["id"]] = true
	var all := entries.duplicate()
	var last: int = entries[-1]["position"] if not entries.is_empty() else -1
	var is_sorted := true
	for one: Dictionary in more:
		if known.has(one["id"]):
			continue
		known[one["id"]] = true
		is_sorted = is_sorted and one["position"] >= last
		last = one["position"]
		all.append(one)
	if not is_sorted:
		all.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["position"] < b["position"])
	return all


## One of the server's as a project reads it, or nothing when it is none. A text that is not there is empty, and a number 0.
static func conversation_of(value: Variant) -> Dictionary:
	var given: Dictionary = value if value is Dictionary else {}
	if not _is_opened(Json.text_of(given, "id")) or Json.text_of(given, "state") == "":
		return {}
	var last := entry_of(given.get("lastEntry"))
	var asked := Json.dictionary_of(given, "rating")
	var rating: Variant = null
	if Json.text_of(asked, "solution") != "":
		rating = {"solution": asked["solution"], "can_rate": Json.yes_of(asked, "canRate"), "answer": Json.text_of(asked, "answer"), "comment": Json.text_of(asked, "comment")}
	return {
		"id": given["id"], "number": maxi(Json.whole_of(given, "number"), 0), "subject": Json.text_of(given, "subject"), "state": given["state"],
		"writable": Json.yes_of(given, "writable") or not given.get("writable") is bool, "created_at": Json.text_of(given, "createdAt"), "unread": maxi(Json.whole_of(given, "unread"), 0),
		"continues": Json.text_of(given, "continues"), "last_entry": null if last.is_empty() else last, "rating": rating,
	}


static func entry_of(value: Variant) -> Dictionary:
	var given: Dictionary = value if value is Dictionary else {}
	if Json.text_of(given, "id") == "" or Json.whole_of(given, "position") < 0:
		return {}
	var attachments: Array[Dictionary] = []
	for one: Variant in Json.list_of(given, "attachments"):
		var file: Dictionary = one if one is Dictionary else {}
		if Json.text_of(file, "id") != "":
			attachments.append({
				"id": file["id"], "name": Json.text_of(file, "name"), "type": Json.text_of(file, "type"), "bytes": maxi(Json.whole_of(file, "bytes"), 0),
				"width": maxi(Json.whole_of(file, "width"), 0), "height": maxi(Json.whole_of(file, "height"), 0),
			})
	var entry := {
		"id": given["id"], "position": given["position"], "kind": _known_of(given, "kind"), "at": _known_of(given, "at"), "text": Json.text_of(given, "text"),
		"markdown": _known_of(given, "markdown"), "author": _known_of(given, "author"), "message_id": _known_of(given, "messageId"),
		"attachments": attachments, "images": [], "status": "sent", "reason": null,
	}
	# Once: a snapshot holds it as it is, however many there are.
	InletConfig._freeze(entry)
	return entry


# Null where there is nothing: every entry has the same keys.
static func _known_of(from: Dictionary, key: String) -> Variant:
	var words := Json.text_of(from, key)
	return null if words == "" else words


# --- What is shown ---


## Conversations the server does not know yet, the last first.
func _waiting() -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	var known := {}
	for item: Outbox.Item in _mine():
		if _is_opened(item.conversation) or known.has(item.conversation):
			continue
		known[item.conversation] = true
		var words := item.said if item.is_raw() else item.body
		var subject := str(words.get("subject", ""))
		if subject == "":
			# SU-010.
			subject = str(words.get("text", "")).lstrip(Text.SPACES).replace("\r", "\n").get_slice("\n", 0).left(80).rstrip(Text.SPACES)
		found.push_front({
			"id": item.conversation, "number": 0, "subject": subject, "state": "open", "writable": true, "created_at": _core.clock.iso(item.at), "unread": 0,
			"continues": "", "last_entry": null, "rating": null,
		})
	return found


func _view(by: InletConversation) -> Dictionary:
	if not _is_here(by):
		return {"conversation": null, "entries": [], "images": [], "can_rate": false, "rating": null, "status": _status}
	var key := by._at
	var held := _held_or_null(key)
	var conversation := _known(key)
	var asked := Json.dictionary_of(conversation, "rating")
	var images: Array[Dictionary] = []
	for one: Composed in _composing:
		if one.by == by:
			images.append({"id": one.picture.id, "state": _state_of(one.picture)})
	for one: Dictionary in _left_out:
		if one["at"] == key:
			images.append({"id": one["id"], "state": "failed"})
	return {
		"conversation": null if conversation.is_empty() else conversation, "entries": _entries(key, held), "images": images, "can_rate": Json.yes_of(asked, "can_rate"),
		"rating": null if Json.text_of(asked, "answer") == "" else {"answer": asked["answer"], "comment": asked["comment"]}, "status": _status_of(by, held),
	}


## What was said, with what still waits. One that failed stands where it was written, and never before one written earlier. The others
## come last.
func _entries(key: String, held: Held) -> Array[Dictionary]:
	var shown: Array[Dictionary] = []
	var places := {}
	var sent := {}
	for entry: Dictionary in held.entries if held != null else []:
		shown.append(entry)
		places[entry["id"]] = shown.size()
		sent[entry["message_id"]] = true
	var at := 0
	var put := 0
	for item: Outbox.Item in _mine():
		# Or a read found it already, while its own answer was lost.
		if item.conversation != key or sent.has(item.message_id):
			continue
		var failure := _failure_of(item)
		var place := shown.size()
		if failure != "" and item.after == "":
			place = put
		elif failure != "" and places.has(item.after):
			place = put + int(str(places[item.after]))
		at = mini(maxi(at, place), shown.size())
		var pictures: Array[Dictionary] = []
		for picture: Outbox.Picture in item.pictures:
			pictures.append({"name": picture.name, "state": _state_of(picture)})
		var entry := {
			"id": null, "position": null, "kind": null, "at": _core.clock.iso(item.at), "text": str((item.said if item.is_raw() else item.body).get("text", "")),
			"markdown": null, "author": null, "message_id": item.message_id, "attachments": [], "images": pictures,
			"status": "sending" if failure == "" else "failed", "reason": null if failure == "" else failure,
		}
		shown.insert(at, entry)
		at += 1
		put += 1
	return shown


func _status_of(by: InletConversation, held: Held) -> String:
	if held != null and held.is_missing:
		return "unavailable"
	if _status in ["waiting-for-token", "unavailable"] or not _is_opened(by._at):
		return _status
	if held != null and held.is_loaded:
		return "ready"
	return "loading" if by.changed.has_connections() else "idle"


# --- Telling the game ---


## What a failure to send or to read says of the whole.
func _set_status_by(answer: Answer) -> void:
	if answer.wait == 0.0:
		return
	if answer.reason == "token-unavailable":
		_set_status("waiting-for-token")
	elif answer.reason == "capability-missing" or (not _is_loaded and _status != "waiting-for-token"):
		_set_status("unavailable")


func _set_status(status: String) -> void:
	if _status != status:
		_status = status
		_changed()


## What `get_snapshot` gives is another from now on. It is told once, at the end of this frame: whoever hears of it may sign out, close or
## write, and nothing here is in the middle of something then.
func _changed() -> void:
	_version += 1
	if not _is_telling:
		_is_telling = true
		_tell.call_deferred()


func _tell() -> void:
	_is_telling = false
	if changed.has_connections():
		var now := get_snapshot()
		if not is_same(now, _told):
			_told = now
			changed.emit(now)
	for one: InletConversation in _listened():
		one._tell()


func _report(answer: Answer) -> void:
	if not answer.is_quiet and not answer.is_left:
		_core.say("Customer support: %s." % answer.reason, answer.detail)
		_say_failed.call_deferred(answer.reason, answer.detail)


func _say_failed(reason: String, detail: Variant) -> void:
	failed.emit(reason, detail)
