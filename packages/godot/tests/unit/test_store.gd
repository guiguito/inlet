extends "res://tests/test_case.gd"

const Store := preload("res://addons/inlet/core/store.gd")
const StoreFiles := preload("res://addons/inlet/core/store_files.gd")
const FOLDER := "user://test-store/"


## A disk that takes nothing while `is_full`, or half of it.
class Disk:
	extends StoreFiles
	var is_full := false
	var takes := -1

	func _put(path: String, text: String) -> bool:
		if is_full:
			return false
		if takes >= 0:
			super(path, text.left(takes))
			return false
		return super(path, text)

	func _add(key: String, text: String) -> bool:
		return false if is_full else super(key, text)


## A device that lets go of nothing, while it `holds`.
class Holding:
	extends StoreFiles
	var holds := true

	func _delete(key: String) -> void:
		if not holds:
			super(key)


func before() -> void:
	after()


func after() -> void:
	if DirAccess.dir_exists_absolute(FOLDER):
		for name: String in DirAccess.get_files_at(FOLDER):
			DirAccess.remove_absolute(FOLDER + name)
		DirAccess.remove_absolute(FOLDER)


func _bytes(name: String) -> PackedByteArray:
	return FileAccess.get_file_as_bytes(FOLDER + name)


func _put(name: String, bytes: PackedByteArray) -> void:
	DirAccess.make_dir_recursive_absolute(FOLDER)
	var file := FileAccess.open(FOLDER + name, FileAccess.WRITE)
	file.store_buffer(bytes)
	file.close()


func test_a_value_is_there_for_the_next_run() -> void:
	var store := StoreFiles.new(FOLDER)
	check_equal(store.read("a"), {})
	check(not DirAccess.dir_exists_absolute(FOLDER), "reading writes nothing")
	for number: int in 5:
		check(store.write("a", {"number": number, "text": "é😀\n"}), "written")
		check_equal(StoreFiles.new(FOLDER).read("a"), {"number": number, "text": "é😀\n"})
	check(store.is_lasting(), "lasting")
	check(store.remove("a"), "removed")
	check_equal(StoreFiles.new(FOLDER).read("a"), {})
	check_equal(store.keys(""), PackedStringArray())


func test_a_file_cut_at_any_byte_gives_the_one_before() -> void:
	var store := StoreFiles.new(FOLDER)
	store.write("a", {"text": "the one before"})
	store.write("a", {"text": "the newer, é😀"})
	var whole := _bytes("a.b.json")
	for length: int in whole.size():
		_put("a.b.json", whole.slice(0, length))
		check_equal(StoreFiles.new(FOLDER).read("a"), {"text": "the one before"}, "cut at %d" % length)
	# And the next one is written over the one that was cut.
	check(StoreFiles.new(FOLDER).write("a", {"text": "next"}), "written")
	check_equal(store.read("a"), {"text": "next"})
	_put("a.b.json", PackedByteArray())
	check_equal(store.read("a"), {"text": "the one before"})


func test_a_row_cut_at_any_byte_leaves_those_before() -> void:
	var store := StoreFiles.new(FOLDER)
	store.append("events-r-1-d", [{"n": 1}, {"n": 2}])
	store.append("events-r-1-d", [{"n": "é😀"}])
	var whole := _bytes("events-r-1-d.rows.jsonl")
	for length: int in range('{"n":1}\n{"n":2}\n'.length(), whole.size()):
		_put("events-r-1-d.rows.jsonl", whole.slice(0, length))
		check_equal(StoreFiles.new(FOLDER).rows("events-r-1-d"), [{"n": 1}, {"n": 2}] as Array[Dictionary], "cut at %d" % length)


func test_two_games_killed_while_they_write_leave_what_is_whole() -> void:
	for round_number: int in 4:
		before()
		var games: Array[int] = []
		for run: String in ["r1", "r2"]:
			games.append(OS.create_process(OS.get_executable_path(), ["--headless", "--path", ProjectSettings.globalize_path("res://"), "-s", "res://tests/writer.gd", "--", ProjectSettings.globalize_path(FOLDER), run]))
		check(await until(func() -> bool: return ["r1", "r2"].all(func(run: String) -> bool: return FileAccess.file_exists(FOLDER + "own-%s.b.json" % run)), 20.0), "both write")
		await tree.create_timer(0.15 + round_number * 0.037).timeout
		for game: int in games:
			OS.kill(game)
		var store := StoreFiles.new(FOLDER)
		for run: String in ["r1", "r2"]:
			var last: int = store.read("own-" + run).get("number", 0)
			var rows := store.rows("events-%s-1-d" % run)
			check(last > 2 and rows.size() >= last - 1 and rows.size() <= last, "%s wrote %d, and %d rows are whole" % [run, last, rows.size()])
			for at: int in rows.size():
				if rows[at]["number"] != at + 1:
					check(false, "row %d is of %s" % [at, rows[at]])
					break


func test_a_file_that_holds_a_resource_or_an_object_is_set_aside_and_runs_nothing() -> void:
	var script := GDScript.new()
	script.source_code = "extends Resource\nfunc _init() -> void:\n\tEngine.set_meta(&\"inlet_ran\", true)\n"
	script.reload()
	var evil := Resource.new()
	evil.set_script(script)
	DirAccess.make_dir_recursive_absolute(FOLDER)
	ResourceSaver.save(evil, FOLDER + "evil.tres")
	ResourceSaver.save(evil, FOLDER + "evil.res")
	var stored: Array[PackedByteArray] = [_bytes("evil.tres"), _bytes("evil.res"), var_to_bytes_with_objects(RefCounted.new()), var_to_str(evil).to_utf8_buffer(), "null".to_utf8_buffer(), "[]".to_utf8_buffer(), '[1,"x",{}]'.to_utf8_buffer()]
	Engine.remove_meta(&"inlet_ran")
	for bytes: PackedByteArray in stored:
		for end: String in [".a.json", ".b.json", ".rows.jsonl"]:
			_put("a" + end, bytes)
		var store := StoreFiles.new(FOLDER)
		check_equal(store.read("a"), {})
		check(store.rows("a").all(func(row: Dictionary) -> bool: return row.is_empty()), "no row")
		check(store.write("a", {"fine": true}), "written over")
		check_equal(store.read("a"), {"fine": true})
	check(not Engine.has_meta(&"inlet_ran"), "it ran")
	ResourceLoader.load(FOLDER + "evil.tres")
	check(Engine.has_meta(&"inlet_ran"), "opened as a resource, it would have run")
	Engine.remove_meta(&"inlet_ran")


func test_a_value_changed_by_hand_is_not_read() -> void:
	var store := StoreFiles.new(FOLDER)
	store.write("a", {"id": 1})
	_put("a.a.json", _bytes("a.a.json").get_string_from_utf8().replace('"id":1', '"id":2').to_utf8_buffer())
	_put("a.b.json", _bytes("a.a.json").get_string_from_utf8().replace("[1,", "[9,").to_utf8_buffer())
	check_equal(store.read("a"), {})


func test_a_full_disk_keeps_everything_in_memory_and_says_so_once() -> void:
	var store := Disk.new(FOLDER)
	var said: PackedStringArray = []
	store.said.connect(func(message: String) -> void: said.append(message))
	store.write("a", {"n": 1})
	store.append("rows", [{"n": 1}])
	store.is_full = true
	check(not store.write("a", {"n": 2}), "refused")
	check(not store.append("rows", [{"n": 2}]), "refused")
	check(not store.append("rows", [{"n": 3}]), "refused")
	check(not store.write("b", {"n": 4}), "refused")
	check_equal(store.read("a"), {"n": 2})
	check_equal(store.rows("rows"), [{"n": 1}, {"n": 2}, {"n": 3}] as Array[Dictionary])
	check_equal(store.keys(""), PackedStringArray(["a", "b", "rows"]))
	check(not store.is_lasting("a") and not store.is_lasting(), "not lasting")
	check_equal(said.size(), 1)
	check_equal(StoreFiles.new(FOLDER).read("a"), {"n": 1})
	# There is room again: what waited is written behind the next.
	store.is_full = false
	check(store.write("c", {"n": 5}), "written")
	check(store.is_lasting(), "lasting")
	var next := StoreFiles.new(FOLDER)
	check_equal(next.read("a"), {"n": 2})
	check_equal(next.read("b"), {"n": 4})
	check_equal(next.rows("rows"), [{"n": 1}, {"n": 2}, {"n": 3}] as Array[Dictionary])


func test_a_disk_that_takes_half_keeps_the_value_before() -> void:
	var store := Disk.new(FOLDER)
	store.write("a", {"n": 1})
	store.takes = 20
	store.write("a", {"n": 2})
	store.write("a", {"n": 3})
	check_equal(StoreFiles.new(FOLDER).read("a"), {"n": 1})
	check_equal(store.read("a"), {"n": 3})


func test_what_is_forgotten_is_in_neither_file() -> void:
	var store := StoreFiles.new(FOLDER)
	store.write("a", {"id": "secret", "x": 1})
	store.write("a", {"x": 1}, true)
	for name: String in DirAccess.get_files_at(FOLDER):
		check(not _bytes(name).get_string_from_utf8().contains("secret"), name)
	check_equal(store.read("a"), {"x": 1})


func test_two_databases_in_one_folder_never_read_each_others_keys() -> void:
	var one := Store.ending("https://a.example", "cdb_111111111111")
	var two := Store.ending("https://a.example", "cdb_222222222222")
	var elsewhere := Store.ending("https://b.example", "cdb_111111111111")
	check(one.length() == 16 and one != two and one != elsewhere, "three endings")
	var store := StoreFiles.new(FOLDER)
	store.write(Store.key_of(Store.REPORT, "run1", "e1", one), {"of": "one"})
	store.write(Store.key_of(Store.REPORT, "run1", "e1", two), {"of": "two"})
	check_equal(StoreFiles.new(FOLDER).read(Store.key_of(Store.REPORT, "run1", "e1", one)), {"of": "one"})
	check_equal(Store.run_of(Store.key_of(Store.REPORT, "run1", "e1", one)), "run1")


func test_the_editor_and_an_export_have_folders_of_their_own() -> void:
	check_equal(StoreFiles.folder(true), "user://inlet-editor/")
	check_equal(StoreFiles.folder(false), "user://inlet/")


func test_one_of_two_takes_what_a_run_left() -> void:
	StoreFiles.new(FOLDER).write("run-x", {"n": 1})
	var first := StoreFiles.new(FOLDER)
	var second := StoreFiles.new(FOLDER)
	check_equal(first.take("run-x"), {"n": 1})
	check_equal(second.take("run-x"), {})


func test_before_the_first_frame_nothing_is_written() -> void:
	var store := StoreFiles.new(FOLDER)
	store.is_held = true
	store.write("a", {"n": 1})
	store.append("b", [{"n": 2}])
	store.write("c", {"n": 3})
	store.remove("c")
	check_equal(store.read("a"), {"n": 1})
	check(store.is_lasting(), "nobody knows yet")
	check(not DirAccess.dir_exists_absolute(FOLDER), "nothing is written")
	store.is_held = false
	check_equal(StoreFiles.new(FOLDER).read("a"), {"n": 1})
	check_equal(StoreFiles.new(FOLDER).rows("b"), [{"n": 2}] as Array[Dictionary])
	check_equal(StoreFiles.new(FOLDER).keys(""), PackedStringArray(["a", "b"]))


func test_past_its_bound_the_oldest_events_go_then_the_oldest_reports() -> void:
	var store := StoreFiles.new(FOLDER)
	store.most = 3000
	var gone: PackedStringArray = []
	store.evicted.connect(func(key: String) -> void: gone.append(key))
	var filling := "x".repeat(500)
	store.write("report-r1-1-d", {"x": filling})
	store.append("events-r1-1-d", [{"x": filling}])
	store.append("events-r2-1-d", [{"x": filling}])
	# r3 is another run, and lives.
	store.write("run-r3", {})
	store.append("events-r3-1-d", [{"x": filling}])
	store.write("installation-id", {"id": "kept"})
	for number: int in 4:
		check(store.write("report-r4-%d-d" % number, {"x": filling}), "written")
	check_equal(gone, PackedStringArray(["events-r1-1-d", "events-r2-1-d", "report-r1-1-d"]))
	check_equal(store.read("installation-id"), {"id": "kept"})
	check_equal(store.rows("events-r3-1-d").size(), 1)


func test_what_must_not_be_lost_is_written_whatever_the_bound() -> void:
	var store := StoreFiles.new(FOLDER)
	store.most = 3000
	store.own_run = "r1"
	store.write("run-r1", {})
	store.append("events-r1-1-d", [{"x": "x".repeat(1200)}])
	store.append("events-r1-2-d", [{"x": "x".repeat(1200)}])
	check(store.write("config-d", {"x": "x".repeat(600)}), "this run's own events make room")
	check_equal(store.keys("events-"), PackedStringArray(["events-r1-2-d"]))
	# Of another run that lives: nothing may go.
	store.own_run = "r9"
	check(not store.write("config-e", {"x": "x".repeat(1500)}), "refused")
	for key: String in ["analytics-opt-out", "installation-id", "support-participant-d"]:
		check(store.write(key, {"x": "x".repeat(1500)}), key)
		check(StoreFiles.new(FOLDER).has(key), key)


func test_a_value_too_large_to_keep_evicts_nothing() -> void:
	var store := StoreFiles.new(FOLDER)
	store.most = 3000
	store.append("events-r1-1-d", [{"n": 1}])
	check(not store.write("config-d", {"x": "x".repeat(5000)}), "refused")
	check_equal(store.rows("events-r1-1-d").size(), 1)


## A disk with room for so many files.
class Small:
	extends StoreFiles
	var files := 0

	func _put(path: String, text: String) -> bool:
		if not FileAccess.file_exists(path) and DirAccess.dir_exists_absolute(_folder) and DirAccess.get_files_at(_folder).size() >= files:
			_is_full = true
			return false
		return super(path, text)


func test_a_full_device_gives_up_events_for_the_opt_out() -> void:
	var store := Small.new(FOLDER)
	store.files = 3
	for number: int in 3:
		store.append("events-r1-%d-d" % number, [{"n": number}])
	check(not store.write("report-r1-1-d", {}), "full")
	check(store.write("analytics-opt-out", {"opted_out": true}), "written")
	check_equal(StoreFiles.new(FOLDER).keys(""), PackedStringArray(["analytics-opt-out", "events-r1-1-d", "events-r1-2-d"]))


## A key that nothing can write.
class Stuck:
	extends StoreFiles
	var is_full := true

	func _put(path: String, text: String) -> bool:
		return false if is_full or path.contains("stuck") else super(path, text)


func test_one_that_cannot_be_written_holds_back_no_other() -> void:
	var store := Stuck.new(FOLDER)
	store.write("stuck", {"n": 1})
	store.write("report-r1-1-d", {"n": 2})
	store.append("events-r1-1-d", [{"n": 3}])
	store.is_full = false
	check(store.write("x", {}), "written")
	var next := StoreFiles.new(FOLDER)
	check_equal(next.read("report-r1-1-d"), {"n": 2})
	check_equal(next.rows("events-r1-1-d"), [{"n": 3}] as Array[Dictionary])
	check_equal(store.read("stuck"), {"n": 1})


## Its file takes half of what is added, once.
class Half:
	extends StoreFiles
	var is_half := false

	func _add(key: String, text: String) -> bool:
		if not is_half:
			return super(key, text)
		is_half = false
		var path := _folder + key + ROWS
		var before_it := FileAccess.get_size(path)
		super(key, text.left(text.length() / 2))
		_take_back(path, before_it)
		return false


func test_a_batch_written_in_half_is_not_there_twice() -> void:
	var store := Half.new(FOLDER)
	store.append("events-r1-1-d", [{"n": 0}])
	store.is_half = true
	check(not store.append("events-r1-1-d", [{"n": 1}, {"n": 2}, {"n": 3}, {"n": 4}]), "refused")
	check(store.write("x", {}), "there is room")
	check_equal(StoreFiles.new(FOLDER).rows("events-r1-1-d").map(func(row: Dictionary) -> int: return row["n"]), [0, 1, 2, 3, 4])


## Another run takes the same value between this one's reading and its removing.
class Late:
	extends StoreFiles
	var others: Dictionary = {}

	func _load(key: String) -> String:
		var text := super(key)
		others = StoreFiles.new(_folder).take(key)
		return text


func test_two_that_read_the_same_do_not_both_take_it() -> void:
	StoreFiles.new(FOLDER).write("run-x", {"n": 1})
	StoreFiles.new(FOLDER).write("run-x", {"n": 2})
	var late := Late.new(FOLDER)
	check_equal(late.take("run-x"), {})
	check_equal(late.others, {"n": 2})
	# Or it had removed one file of the two only.
	StoreFiles.new(FOLDER).write("run-x", {"n": 1})
	StoreFiles.new(FOLDER).write("run-x", {"n": 2})
	DirAccess.remove_absolute(FOLDER + "run-x.a.json")
	check_equal(StoreFiles.new(FOLDER).take("run-x"), {})


func test_a_number_no_engine_can_hold_is_no_value() -> void:
	_put("a.a.json", ('[99999999999999999999999999,"%s",{}]' % "0".repeat(64)).to_utf8_buffer())
	var store := StoreFiles.new(FOLDER)
	check_equal(store.read("a"), {})
	check(store.write("a", {"n": 1}), "written")
	check_equal(StoreFiles.new(FOLDER).read("a"), {"n": 1})


## Counts the whole files that are read.
class Counting:
	extends StoreFiles
	var reads := 0

	func _slot(path: String) -> Slot:
		reads += 1
		return super(path)


func test_a_value_written_again_is_not_read_first_unless_another_run_wrote_it() -> void:
	var store := Counting.new(FOLDER)
	store.write("a", {"n": 1})
	store.reads = 0
	for number: int in 4:
		store.write("a", {"n": number})
	check_equal(store.reads, 0)
	StoreFiles.new(FOLDER).write("a", {"n": "other"})
	StoreFiles.new(FOLDER).write("a", {"n": "other again"})
	check(store.write("a", {"n": "last"}), "written")
	check_equal(StoreFiles.new(FOLDER).read("a"), {"n": "last"})
	StoreFiles.new(FOLDER).remove("a")
	store.write("a", {"n": "after"})
	check_equal(StoreFiles.new(FOLDER).read("a"), {"n": "after"})


func test_a_large_value_is_written_by_a_thread() -> void:
	var store := StoreFiles.new(FOLDER)
	var large := {"values": range(20_000).map(func(number: int) -> String: return "value %d" % number)}
	store.write_large("config-d", large)
	check_equal(store.read("config-d") == large, true)
	# The same key again, before the first is written, then another for good: in their order.
	store.write_large("config-d", {"n": 2})
	check(await until(func() -> bool: return store.is_lasting()), "written")
	check_equal(StoreFiles.new(FOLDER).read("config-d"), {"n": 2})
	store.write_large("config-d", large)
	check(store.remove("config-d"), "removed")
	await frames(3)
	check_equal(StoreFiles.new(FOLDER).keys(""), PackedStringArray())
	store.write_large("config-d", large)
	store.finish()
	check_equal(StoreFiles.new(FOLDER).read("config-d") == large, true)
	await frames(2)


func test_a_device_that_stores_nothing_keeps_all_in_memory() -> void:
	var store := Store.new()
	store.write("a", {"n": 1})
	store.append("b", [{"n": 2}])
	check(not store.is_lasting() and not store.is_lasting("nothing"), "not lasting")
	check_equal(store.read("a"), {"n": 1})
	check_equal(store.rows("b"), [{"n": 2}] as Array[Dictionary])
	check_equal(store.take("a"), {"n": 1})
	check_equal(store.take("a"), {})


func test_the_folder_is_the_players_alone() -> void:
	StoreFiles.new(FOLDER).write("a", {})
	if OS.get_name() in ["macOS", "Linux"]:
		check_equal(FileAccess.get_unix_permissions(FOLDER) & 511, 448)
	else:
		check(true, "this system knows no such thing")


func test_what_the_device_would_not_remove_is_not_there_and_goes_as_soon_as_it_can() -> void:
	StoreFiles.new(FOLDER).write("secret", {"a": 1})
	var before_it: Array[Dictionary] = [{"n": 1}]
	StoreFiles.new(FOLDER).append("rows", before_it)
	var store := Holding.new(FOLDER)
	check(not store.remove("secret") and not store.remove("rows"), "refused")
	check(not store.has("secret") and store.read("secret").is_empty() and store.take("secret").is_empty() and store.rows("rows").is_empty(), "as if it were not there")
	check_equal(store.keys(""), PackedStringArray())
	# New ones do not bring the old ones back.
	var after_it: Array[Dictionary] = [{"n": 2}]
	store.append("rows", after_it)
	check_equal(store.rows("rows"), after_it)
	store.append("rows", after_it)
	check_equal(store.rows("rows").size(), 2, "those that wait stay")
	store.write("secret", {"b": 2})
	check_equal(store.read("secret"), {"b": 2})
	check(not (_bytes("secret.a.json") + _bytes("secret.b.json")).get_string_from_utf8().contains('"a"'), "in neither file")
	check(not store.remove("secret"), "refused again")
	store.holds = false
	store.write("other", {})
	check_equal(StoreFiles.new(FOLDER).read("secret"), {})
	check_equal(StoreFiles.new(FOLDER).rows("rows").size(), 2)
