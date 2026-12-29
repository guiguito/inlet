extends Node
## Mistakes that games make, each a method, so that what the engine really says of them is known on every version. What a player
## may have typed is `TYPED`, or `WORD`, and stands wherever a game would put it.

const TYPED := "zoé@example.com"
## A node's name cannot hold a point nor an `@`.
const WORD := "Zoé Smith"

signal opened(by: String)

@onready var nothing: Variant = null
var typed_names: Array[String] = []


@warning_ignore_start("unsafe_method_access", "unsafe_property_access", "unsafe_call_argument", "unsafe_cast", "return_value_discarded", "integer_division", "narrowing_conversion")


## Each is a mistake of GDScript itself, which a release export does not raise.
func script_mistakes() -> Dictionary[String, Callable]:
	var saved: Variant = {"alice@example.com": 1}
	var player: Variant = self
	var number: Variant = 3
	var list: Variant = [1, 2]
	return {
		"a key that is not there": func() -> void: print(saved["bob@example.com"]),
		"a key of words": func() -> void: print(saved[WORD]),
		"a key that is a telephone": func() -> void: print(saved["+33 6 12 34 56 78"]),
		"a key with quotes": func() -> void: print(saved["a' on a base object of type 'Zoé Smith"]),
		"a key that is a name": func() -> void: print(saved["speed"]),
		"a key that is a number": func() -> void: print(saved[612345678901]),
		"a key that is a place": func() -> void: print(saved[Vector2(1, 2)]),
		"a property that is not there": func() -> void: print(player.speeed),
		"a property set that is not there": func() -> void: player.speeed = TYPED,
		"a property found by what was typed": func() -> void: player[TYPED] = 1,
		"a property of nothing": func() -> void: print(nothing.speed),
		"a property of nothing, set": func() -> void: nothing.speed = 1,
		"an index too far": func() -> void: print(list[7]),
		"an index too far, set": func() -> void: list[7] = 1,
		"an index that is text": func() -> void: print(list[TYPED]),
		"a function that is not there": func() -> void: player.opeen(),
		"a function of nothing": func() -> void: nothing.open(),
		"a function of a number": func() -> void: number.open(),
		"too few arguments": func() -> void: player.add_child(),
		"too many arguments": func() -> void: player.get_parent(1, 2),
		"an argument of another kind": func() -> void: player.add_child(TYPED),
		"an argument of another class": func() -> void: player.add_child(RefCounted.new()),
		"a sum of two kinds": func() -> void: print(number + list),
		"a sum with text": func() -> void: print(number + (TYPED as Variant)),
		"a division by zero": func() -> void: print(number / (0 as Variant)),
		"a remainder by zero": func() -> void: print(number % (0 as Variant)),
		"a loop over nothing": func() -> void:
			for one: Variant in nothing:
				print(one),
		"a freed object, read": func() -> void:
			var gone: Variant = _freed()
			print(gone.name),
		"a value of another kind for a variable": func() -> void:
			var whole: int = list
			print(whole),
		"an object of another class for a variable": func() -> void:
			var here: Node2D = player
			print(here),
		"a list of another kind": func() -> void: typed_names = [1, 2] as Variant,
		"an assertion": func() -> void: assert(false, "Zoé has left"),
		"a cast that cannot be": func() -> void: print(list as int),
		"int of a list": func() -> void: print(int(list)),
		"len of a number": func() -> void: print(len(number)),
	}


func _freed() -> Variant:
	var node := Node.new()
	node.free()
	return node


## Each is an error of the engine that a script caused, which a release export says too.
func engine_mistakes() -> Dictionary[String, Callable]:
	return {
		"a node that is not there": func() -> void: get_node(NodePath(WORD + "/Weapon")),
		"a node that is not there, from the root": func() -> void: get_node(NodePath("/root/" + WORD)),
		"a child added twice": func() -> void:
			var child := Node.new()
			child.name = WORD
			add_child(child)
			add_child(child)
			child.free(),
		"a child added to itself": func() -> void:
			var child := Node.new()
			child.name = WORD
			child.add_child(child)
			child.free(),
		"a child that is another's": func() -> void: remove_child(get_parent()),
		"a scene that is not there": func() -> void: load("res://levels/thrid.tscn"),
		"a file that is not there": func() -> void: load("user://" + WORD + ".tres"),
		"a file elsewhere": func() -> void: load("/Users/alice/save.tres"),
		"a scene to change to that is not there": func() -> void: get_tree().change_scene_to_file("res://levels/thrid.tscn"),
		"a signal that is not there": func() -> void: emit_signal(&"openned"),
		"a signal that is not there, connected": func() -> void: connect(&"openned", queue_free),
		"a signal connected twice": func() -> void:
			opened.connect(_opened)
			opened.connect(_opened)
			opened.disconnect(_opened),
		"a signal that was not connected": func() -> void: opened.disconnect(_opened),
		"a signal with too few arguments": func() -> void:
			opened.connect(_opened_by_two)
			opened.emit(TYPED)
			opened.disconnect(_opened_by_two),
		"a call through a name": func() -> void: callv(&"add_child", []),
		"JSON that is none": func() -> void: JSON.parse_string("{\"name\": Zoé}"),
		"JSON that is cut": func() -> void: JSON.parse_string("{\"name\": "),
		"text that is no number": func() -> void: ("9".repeat(30) + TYPED).to_int(),
		"text that is no hexadecimal": func() -> void: TYPED.hex_to_int(),
		"an animation that is not there": func() -> void:
			var player := AnimationPlayer.new()
			add_child(player)
			player.play(WORD)
			player.free(),
		"meta that is not there": func() -> void: get_meta(&"zoe_smith_1987"),
		"a meta name that cannot be": func() -> void: set_meta(StringName(TYPED), 1),
		"a setting that is not there": func() -> void: ConfigFile.new().get_value("players", TYPED),
		"a folder that is not there": func() -> void: DirAccess.get_files_at("user://" + WORD),
		"a file read that is not there": func() -> void: FileAccess.get_file_as_string("/Users/alice/save.txt"),
		"an input action that is not there": func() -> void: Input.is_action_pressed(&"jmup"),
		"a node outside the tree": func() -> void:
			var alone := Node3D.new()
			print(alone.global_position)
			alone.free(),
		"a tween without a tree": func() -> void:
			var alone := Node.new()
			alone.create_tween()
			alone.free(),
		"a timer outside the tree": func() -> void:
			var alone := Timer.new()
			alone.start(1)
			alone.free(),
		"a request that is under way": func() -> void:
			var alone := HTTPRequest.new()
			alone.request("https://example.com/" + TYPED)
			alone.free(),
		"an address that is none": func() -> void:
			var request := HTTPRequest.new()
			add_child(request)
			request.request("zoé smith")
			request.free(),
		"a look at oneself": func() -> void:
			var thing := Node3D.new()
			add_child(thing)
			thing.look_at(Vector3.ZERO)
			thing.free(),
		"a list that is read only": func() -> void:
			var fixed := [1]
			fixed.make_read_only()
			fixed.append(2),
		"a list that is empty": func() -> void: [].pop_at(3),
		"a pick from nothing": func() -> void: [].pick_random(),
		"base64 that is none": func() -> void: Marshalls.base64_to_raw("é!"),
		"a pattern that is none": func() -> void: RegEx.create_from_string("("),
		"an image of nothing": func() -> void: Image.create_empty(0, 0, false, Image.FORMAT_RGB8),
		"an image that is none": func() -> void: Image.new().load_png_from_buffer(TYPED.to_utf8_buffer()),
		"a pixel outside": func() -> void: Image.create_empty(2, 2, false, Image.FORMAT_RGB8).get_pixel(5, 5),
		"a thread without work": func() -> void: Thread.new().wait_to_finish(),
		"a group without a name": func() -> void: add_to_group(&""),
		"a child too far": func() -> void: get_child(999),
		"an owner that is not above": func() -> void:
			var child := Node.new()
			child.owner = self
			child.free(),
		"a text that is not a format": func() -> void: print("%d and %d" % [1]),
		"a class that is not there": func() -> void: ClassDB.instantiate(&"Zoe"),
		"a translation without a language": func() -> void: TranslationServer.set_locale("zoé smith"),
		"a resource saved nowhere": func() -> void: ResourceSaver.save(Resource.new(), "/nowhere/" + WORD + ".tres"),
		"a sound bus that is not there": func() -> void: AudioServer.set_bus_volume_db(99, 0.0),
	}


func _opened(_by: String) -> void:
	pass


func _opened_by_two(_by: String, _and: String) -> void:
	pass
