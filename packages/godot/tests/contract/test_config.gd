extends "res://tests/test_case.gd"
## The config module against a real Inlet: a published version, a split and an unpublication reach the client.

const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const FOLDER := "user://inlet-editor/"
const NAME := "Godot config"

var url := OS.get_environment("INLET_TEST_URL")
var inlet: Inlet
var config: InletConfig
var secret: Inlet.Core.Requests
var database := ""
var failures_heard: Array[Array] = []


func before() -> void:
	clean()
	inlet = _game()
	secret = Inlet.Core.Requests.new(inlet, url, OS.get_environment("INLET_TEST_SECRET"))
	var made := await _ask(HTTPClient.METHOD_POST, "/v1/projects/%s/config-databases" % OS.get_environment("INLET_TEST_PROJECT"), {"name": NAME + str(randi())})
	database = Json.text_of(made, "id")
	check(database.begins_with("cfg_"), str(made))


func after() -> void:
	await tree.process_frame
	secret.close()
	inlet.free()
	clean()


func clean() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)


func _game() -> Inlet:
	var game := Inlet.new()
	game.setup({"base_url": url, "publishable_key": OS.get_environment("INLET_TEST_PUBLISHABLE"), "version": "1.0.0", "send_from_editor": true})
	tree.root.add_child(game)
	return game


func _start(options: Dictionary = {}) -> void:
	config = inlet.config
	config.failed.connect(func(reason: String, detail: Variant) -> void: failures_heard.append([reason, detail]))
	check(config.init({"database_id": database}.merged(options)), "init")


func _ask(method: HTTPClient.Method, path: String, body: Dictionary = {}) -> Dictionary:
	var answer := await secret.send(method, path, {}, PackedByteArray() if body.is_empty() else Json.write(body).to_utf8_buffer(), 20.0)
	var said: Dictionary = answer["body"] if answer["body"] is Dictionary else {}
	var status: int = answer["status"]
	check(status >= 200 and status < 300, "%s answered %d: %s" % [path, status, said])
	return said


func _publish(template: Dictionary) -> void:
	var draft := await _ask(HTTPClient.METHOD_GET, "/v1/config-databases/%s/draft" % database)
	var saved := await _ask(HTTPClient.METHOD_PUT, "/v1/config-databases/%s/draft" % database, {"template": template, "revision": draft["revision"]})
	await _ask(HTTPClient.METHOD_POST, "/v1/config-databases/%s/publish" % database, {"revision": saved["revision"]})


static func _template(health: int, with_split: bool = false) -> Dictionary:
	var conditions := []
	var conditional := []
	if with_split:
		conditions = [{"id": "cnd_split1", "name": "Doors", "kind": "split", "experiment": "door", "unit": "installation", "rules": [], "variants": [{"key": "red", "weight": 10000}, {"key": "blue", "weight": 0}]}]
		conditional = [{"condition": "cnd_split1", "variant": "red", "value": "red"}, {"condition": "cnd_split1", "variant": "blue", "value": "blue"}]
	return {"conditions": conditions, "parameters": [
		{"key": "boss_health", "type": "number", "default": health},
		{"key": "door_colour", "type": "string", "default": "grey", "conditional": conditional},
		{"key": "shop_open", "type": "boolean", "default": true, "live": true},
		{"key": "waves", "type": "json", "default": {"first_wave": [1, 2, 3], "itemName": "Orc"}},
	]}


func test_a_published_version_a_split_and_an_unpublication_reach_the_client() -> void:
	await _publish(_template(240))
	_start({"attributes": {"level": 3}, "defaults": {"boss_health": 300}})
	check_equal(await config.ready(10.0), true)
	check_equal(config.get_int("boss_health"), 240)
	check_equal(config.get_json("waves"), {"first_wave": [1, 2, 3], "itemName": "Orc"})
	check(config.get_installation_id() != "", "no installation")
	check_equal(config.get_details("boss_health")["version"], 1)
	# The same again: nothing changed.
	check_equal(await config.refresh(), true)
	check_equal(config.activate(), PackedStringArray())
	await _publish(_template(100, true))
	await config.refresh()
	check_equal(config.get_int("boss_health"), 240, "it waits")
	check_equal(config.activate(), PackedStringArray(["boss_health", "door_colour"]))
	check_equal([config.get_int("boss_health"), config.get_string("door_colour"), config.get_experiments()], [100, "red", {"door": "red"}])
	# The next launch of the game has it from the start.
	await frames(10)
	inlet.free()
	inlet = _game()
	secret = Inlet.Core.Requests.new(inlet, url, OS.get_environment("INLET_TEST_SECRET"))
	_start()
	check_equal(config.get_int("boss_health"), 100)
	await config.ready(10.0)
	var made := await _ask(HTTPClient.METHOD_GET, "/v1/config-databases/%s" % database)
	await _ask(HTTPClient.METHOD_POST, "/v1/config-databases/%s/unpublish" % database, {"confirm": made["name"]})
	await config.refresh()
	check_equal([config.get_int("boss_health", 300), config.get_experiments()], [300, {}])
	check_equal(failures_heard, [] as Array[Array])


func test_a_live_parameter_changes_in_a_running_game_and_the_others_wait() -> void:
	await _publish(_template(240))
	_start()
	check_equal(await config.ready(10.0), true)
	check_equal(config.get_bool("shop_open"), true)
	var template := _template(100)
	var shop: Dictionary = template["parameters"][2]
	shop["default"] = false
	await _publish(template)
	check_equal(await config.refresh(), true)
	check_equal([config.get_bool("shop_open", true), config.get_int("boss_health")], [false, 240])
	check_equal(config.activate(), PackedStringArray(["boss_health"]))
	check_equal(failures_heard, [] as Array[Array])


func test_a_change_of_user_brings_their_values_at_once() -> void:
	var template := _template(240)
	template["conditions"] = [{"id": "cnd_alice1", "name": "Alice", "kind": "match", "rules": [{"attribute": "userId", "operator": "in", "value": ["alice"]}]}]
	var health: Dictionary = template["parameters"][0]
	health["conditional"] = [{"condition": "cnd_alice1", "value": 7}]
	await _publish(template)
	_start()
	check_equal(await config.ready(10.0), true)
	check_equal(config.get_int("boss_health"), 240)
	inlet.set_user_id("alice")
	check(await until(func() -> bool: return config.get_int("boss_health") == 7, 10.0), "not theirs")
	inlet.set_user_id(null)
	check(await until(func() -> bool: return config.get_int("boss_health") == 240, 10.0), "still theirs")
	check_equal(failures_heard, [] as Array[Array])
