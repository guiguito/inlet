extends "res://tests/test_case.gd"
## An autoload whose crash module is on, as in an exported game, with a server that is none.

const FakeRequests := preload("res://tests/fake_requests.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const FOLDER := "user://inlet-editor/"
const ONCE := {"dedupe": false}

var inlet: Inlet
var crash: InletCrash
var server := FakeRequests.new()
## `[id, reason]`, and the IDs.
var drops: Array[Array] = []
var sent: PackedStringArray = []


func before() -> void:
	clean()


func after() -> void:
	if inlet != null:
		inlet.free()
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


## Another run of the game. The one before is left as a killed one would, or ends as it should.
func start(options: Dictionary = {}) -> void:
	prepare(options)
	tree.root.add_child(inlet)
	await frames(3)


## The same, before the first frame.
func prepare(options: Dictionary = {}) -> void:
	inlet = Inlet.new()
	crash = inlet.crash
	crash._can_watch = true
	check(inlet.setup({"base_url": "https://inlet.example.com", "publishable_key": "ipk_x"}), "setup")
	inlet._core.requests = server
	crash.dropped.connect(func(id: String, reason: String, _detail: Variant) -> void: drops.append([id, reason]))
	crash.sent.connect(func(id: String, _report: Dictionary, _envelope: Dictionary) -> void: sent.append(id))
	check(crash.init({"database_id": "cdb_123456789012"}.merged(options)), "init")


func reports(count: int = 1, seconds: float = 3.0) -> Array[Dictionary]:
	await until(func() -> bool: return server.reports().size() >= count, seconds)
	# One too many would come now.
	await frames(10)
	check_equal(server.reports().size(), count, "reports")
	return server.reports()


static func exception(report: Dictionary) -> Dictionary:
	return Json.dictionary_of(report, "exception")
