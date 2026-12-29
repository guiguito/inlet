extends "res://tests/test_case.gd"
## The support module alone, over a core whose time a test moves, a device that outlives the run, and an Inlet in memory. So an hour of
## polls takes a moment, and everything happens in the same order each time.

const Core := preload("res://addons/inlet/core/core.gd")
const FakeClock := preload("res://tests/fake_clock.gd")
const FakeSupport := preload("res://tests/fake_support.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Outbox := preload("res://addons/inlet/support/outbox.gd")
const Secret := preload("res://addons/inlet/support/secret.gd")
const Store := preload("res://addons/inlet/core/store.gd")
const Text := preload("res://addons/inlet/core/text.gd")
const DATABASE := "sup_9rdayr4rstbv"
const GET := HTTPClient.METHOD_GET
const POST := HTTPClient.METHOD_POST


## What several runs share, one after the other or at once.
class Disk:
	extends Store
	var files: Dictionary[String, String]
	var refuses_to_write: Array[bool]
	var refuses_to_remove: Array[bool]

	func _init(of: Array) -> void:
		_lasts = true
		files = of[0]
		refuses_to_write = of[1]
		refuses_to_remove = of[2]

	func _load(key: String) -> String:
		return files.get(key, "")

	func _save(key: String, text: String) -> bool:
		if not refuses_to_write[0]:
			files[key] = text
		return not refuses_to_write[0]

	func _delete(key: String) -> void:
		if not refuses_to_remove[0]:
			files.erase(key)

	func _claim(key: String) -> bool:
		var was_there := files.has(key) and not refuses_to_remove[0]
		_delete(key)
		return was_there

	func _list() -> Dictionary[String, int]:
		var found: Dictionary[String, int] = {}
		for key: String in files:
			found[key] = files[key].length()
		return found

	func _exists(key: String) -> bool:
		return files.has(key)


## Its waits are of the test's clock.
class SlowCore:
	extends Core
	signal _passed()
	var due: Array[Array] = []
	var is_dead := false
	var _next := 0

	func after(seconds: float, what: Callable) -> void:
		_next += 1
		due.append([clock.ticks() + maxf(seconds, 0.001), _next, what])

	func wait(seconds: float) -> void:
		var one := Waiting.new()
		after(seconds, one.end)
		await one.ended


class Waiting:
	extends RefCounted
	signal ended()

	func end() -> void:
		ended.emit()


var files: Dictionary[String, String] = {}
var no_write: Array[bool] = [false]
var no_remove: Array[bool] = [false]
var clock := FakeClock.new()
var server := FakeSupport.new(clock)
var core: SlowCore
var support: InletSupport
var cores: Array[SlowCore] = []
var node := Node.new()
var reasons: PackedStringArray = []
## Everything the module said: to `debug_message` and by `failed`.
var said: PackedStringArray = []


func before() -> void:
	tree.root.add_child(node)


func after() -> void:
	for one: SlowCore in cores:
		one.due.clear()
	await frames(1)
	node.free()


## A run whose module has not started.
func game() -> void:
	core = SlowCore.new(node, Disk.new([files, no_write, no_remove]), clock)
	cores.append(core)
	core.store.is_held = true
	core.debug_message.connect(func(message: String, detail: Variant) -> void: said.append(message + " " + str(detail)))
	check_equal(core.connect_to({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x", "version": "1.2.0", "build": "7"}), "")
	core.requests = server
	core.health = Core.Health.new(clock, server)
	# As a real one, it never answers within the call.
	var here := core
	server.travel = func() -> void: await here.wait(0.01)
	support = InletSupport.new(core, &"support")
	support._is_minimised = func() -> bool: return false
	support.failed.connect(func(reason: String, detail: Variant) -> void:
		reasons.append(reason)
		said.append(reason + " " + str(detail)))


## Another run of the game, past its first frame. The one before is left as a killed one would.
func start(options: Dictionary = {}) -> void:
	game()
	check(support.init({"database_id": DATABASE}.merged(options, true)), "init")
	first_frame()


func first_frame() -> void:
	core.store.is_held = false
	core.runs.begin()
	support._first_frame()
	support._runs_looked_at()


## Nothing of the run goes on, and its mark goes as after three minutes.
func kill(of: SlowCore = core) -> void:
	of.is_dead = true
	of.due.clear()
	files.erase("run-" + of.runs.id())


func with_tokens(options: Dictionary = {}) -> Dictionary:
	return {"get_user_token": func() -> Variant: return server.token(core.identity.current_user_id())}.merged(options, true)


## Time passes, in the order of what is due. What is deferred to the end of a frame is, now and then.
func pass_time(seconds: float) -> void:
	var end := clock.seconds + seconds
	await frames(1)
	while true:
		var first: Array = []
		var of: SlowCore = null
		for one: SlowCore in cores:
			for each: Array in one.due if not one.is_dead else []:
				if first.is_empty() or each[0] < first[0] or (each[0] == first[0] and each[1] < first[1]):
					first = each
					of = one
		if first.is_empty() or first[0] > end:
			break
		of.due.erase(first)
		var at: float = first[0]
		var step := at - clock.seconds
		if step > 0.0:
			clock.pass_time(step)
		var what: Callable = first[2]
		if what.is_valid():
			what.call()
		if core.due.size() < 64 and support._is_telling:
			await frames(1)
	clock.pass_time(maxf(end - clock.seconds, 0.0))
	await frames(1)


## What a coroutine gives, while time passes.
func done(work: Callable) -> Variant:
	var race := Core.Race.new()
	race.run(work)
	for _step: int in 200:
		if race.is_over:
			break
		await pass_time(0.05)
	check(race.is_over, "it never ended")
	return race.result


static func texts(one: InletConversation) -> Array[String]:
	var all: Array[String] = []
	for entry: Dictionary in one.get_snapshot()["entries"]:
		all.append(entry["text"])
	return all


static func statuses(one: InletConversation) -> Array[String]:
	var all: Array[String] = []
	for entry: Dictionary in one.get_snapshot()["entries"]:
		all.append(entry["status"])
	return all


func listed() -> Array[Dictionary]:
	return support.get_snapshot()["conversations"]


static func entry(one: InletConversation, at: int) -> Dictionary:
	return one.get_snapshot()["entries"][at]


static func images(one: InletConversation) -> Array[Dictionary]:
	return one.get_snapshot()["images"]


## What was asked by the post at a place.
func body(at: int) -> Dictionary:
	return server.posts()[at]["body"]


func secret_of(one: Dictionary) -> String:
	return Json.text_of(Json.dictionary_of(one, "headers"), "Inlet-Participant")


func token_in(one: Dictionary) -> String:
	return Json.text_of(Json.dictionary_of(one, "headers"), "Inlet-User-Token")


func kept(kind: String) -> Array[String]:
	return files.keys().filter(func(key: String) -> bool: return key.begins_with(kind))


static func png(side: int = 8) -> PackedByteArray:
	var image := Image.create_empty(side, side, false, Image.FORMAT_RGB8)
	image.fill(Color.RED)
	return image.save_png_to_buffer()
