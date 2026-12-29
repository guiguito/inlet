extends "res://tests/test_case.gd"
## GD-071, GD-072: a picture made to fit, and a screenshot.

const Pictures := preload("res://addons/inlet/feedback/pictures.gd")
const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const ALL: PackedStringArray = ["image/jpeg", "image/png", "image/webp"]
const MOST := 10 * 1024 * 1024


static func noise(width: int, height: int) -> Image:
	var bytes := Crypto.new().generate_random_bytes(65536)
	var all := PackedByteArray()
	while all.size() < width * height * 3:
		all.append_array(bytes)
	all.resize(width * height * 3)
	return Image.create_from_data(width, height, false, Image.FORMAT_RGB8, all)


static func decoded(made: Dictionary) -> Image:
	var image := Image.new()
	var bytes: PackedByteArray = made["bytes"]
	match made["media_type"]:
		"image/webp":
			image.load_webp_from_buffer(bytes)
		"image/jpeg":
			image.load_jpg_from_buffer(bytes)
		_:
			image.load_png_from_buffer(bytes)
	return image


func test_a_picture_is_given_in_a_type_that_is_accepted() -> void:
	var image := noise(64, 32)
	for type: String in ALL:
		var made := Pictures.fit(image, [type], MOST)
		check_equal(made["ok"], true, type)
		check_equal(made["media_type"], type)
		var sent: PackedByteArray = made["bytes"]
		check_equal(Pictures.sniff(sent), type)
		check_equal(decoded(made).get_size(), Vector2i(64, 32))
	check_equal(Pictures.fit(image, ["image/gif"], MOST)["ok"], false, "none")
	check_equal(Pictures.fit(Image.new(), ALL, MOST)["ok"], false, "empty")
	check_equal(Pictures.fit(image, ALL, 10)["ok"], false, "cannot be made so small")
	check_equal(image.get_size(), Vector2i(64, 32), "left as it was")


func test_quality_goes_before_pixels() -> void:
	var image := noise(256, 256)
	var large := Pictures.fit(image, ["image/jpeg"], MOST)
	var bytes: PackedByteArray = large["bytes"]
	var made := Pictures.fit(image, ["image/jpeg"], bytes.size() - 1)
	check_equal(decoded(made).get_size(), Vector2i(256, 256))
	var small := Pictures.fit(image, ALL, 4000)
	var fitted: PackedByteArray = small["bytes"]
	check(Json.yes_of(small, "ok") and fitted.size() <= 4000, "fits")
	check(decoded(small).get_width() < 256, "smaller")


func test_an_8k_picture_fits_the_bytes_and_the_pixels() -> void:
	var made := Pictures.fit(noise(7680, 4320), ALL, MOST)
	check_equal(made["ok"], true, "fits")
	var bytes: PackedByteArray = made["bytes"]
	check(bytes.size() <= MOST, "bytes")
	var size := decoded(made).get_size()
	check(size.x * size.y <= Pictures.MOST_PIXELS and size.x > 3000, str(size))


func test_the_time_of_a_picture_of_2160_lines() -> void:
	var image := noise(3840, 2160)
	var began := Time.get_ticks_msec()
	var made := Pictures.fit(image, ALL, MOST)
	print("      a 3840 by 2160 picture of noise: %d ms" % (Time.get_ticks_msec() - began))
	check_equal(made["ok"], true, "fits")


func test_the_work_is_not_on_the_main_thread_where_there_are_threads() -> void:
	var jobs: Array[Pictures.Apart] = []
	var frames_before := Engine.get_process_frames()
	var made: Dictionary = await Pictures.fit_apart(noise(1920, 1080), ALL, MOST, jobs)
	check_equal(made["ok"], true, "fits")
	check(Engine.get_process_frames() > frames_before, "the game went on")
	check(jobs.is_empty(), "joined")


func test_a_screenshot_of_a_run_without_a_display_is_null() -> void:
	var inlet := Inlet.new()
	tree.root.add_child(inlet)
	var menu := ColorRect.new()
	tree.root.add_child(menu)
	var image: Image = await inlet.take_screenshot([menu])
	check(image == null, "nothing is drawn")
	check(menu.visible, "left as it was")
	menu.free()
	inlet.free()


func test_a_screenshot_hides_what_it_was_told_to_and_shows_it_again() -> void:
	var menu := ColorRect.new()
	var already := ColorRect.new()
	already.visible = false
	var layer := CanvasLayer.new()
	var world := Node3D.new()
	var plain := Node.new()
	var freed := ColorRect.new()
	for one: Node in [menu, already, freed, layer, world, plain]:
		tree.root.add_child(one)
	var seen: Array[bool] = []
	var draw := func() -> Image:
		seen.append_array([menu.visible, already.visible, layer.visible, world.visible])
		freed.free()
		return Image.create_empty(1, 1, false, Image.FORMAT_RGB8)
	var image: Image = await Inlet.hidden_while([menu, already, freed, layer, world, plain], tree, draw)
	check(image != null, "an image")
	check_equal(seen, [false, false, false, false])
	check(menu.visible and not already.visible and layer.visible and world.visible, "as they were")
	layer.free()
	world.free()
	plain.free()
	menu.free()
	already.free()


func test_what_stays_compressed_is_refused_and_every_loop_ends() -> void:
	for format: Image.Format in [Image.FORMAT_ETC2_R11S, Image.FORMAT_ETC2_RG11S, Image.FORMAT_ETC2_RGB8A1]:
		check_equal(Pictures.fit(Image.create_empty(8, 8, false, format), ALL, MOST)["ok"], false, str(format))
	check_equal(Pictures.fit(noise(8, 8), ALL, 0)["ok"], false, "nothing fits in nothing")


func test_linear_light_is_given_as_the_screen_shows_it_down_to_the_darkest() -> void:
	var linear := Image.create_empty(256, 1, false, Image.FORMAT_RGBAH)
	for at: int in 256:
		linear.set_pixel(at, 0, Color(at / 255.0, at / 255.0, at / 255.0).srgb_to_linear())
	for format: Image.Format in [Image.FORMAT_RGBAH, Image.FORMAT_RGBH]:
		var given: Image = linear.duplicate()
		given.convert(format)
		var made := Pictures.to_srgb(given)
		check_equal(made.get_format(), Image.FORMAT_RGBA8)
		var wrong := 0
		for at: int in 256:
			var pixel := made.get_pixel(at, 0)
			wrong = maxi(wrong, absi(pixel.r8 - at))
			check_equal(pixel.a8, 255, "alpha")
		check(wrong <= 1, "%d off" % wrong)
		check_equal(given.get_format(), format, "left as it was")
	var plain := noise(2, 2)
	check(Pictures.to_srgb(plain) == plain, "what is not linear is left")
	var dark := Image.create_empty(32, 32, false, Image.FORMAT_RGBH)
	dark.fill(Color(0.2158, 0.2158, 0.2158))
	var sent := Pictures.fit(dark, ["image/png"], MOST)
	check(absf(decoded(sent).get_pixel(3, 3).r - 0.5) < 0.01, "as it looked")


func test_a_stopped_picture_is_let_go() -> void:
	check_equal(Pictures.fit(noise(64, 64), ALL, MOST, [true])["ok"], false)


func test_linear_light_is_made_ready_apart_and_the_game_goes_on() -> void:
	var image := noise(1600, 900)
	image.convert(Image.FORMAT_RGBAH)
	var jobs: Array[Pictures.Apart] = []
	var given: Array[Image] = []
	var ask := func() -> void: given.append(await Pictures.to_srgb_apart(image, jobs))
	var began := Time.get_ticks_usec()
	ask.call()
	var held := Time.get_ticks_usec() - began
	check_equal(jobs.size(), 1, "at work")
	check(await until(func() -> bool: return given.size() == 1, 20.0), "it ends")
	check(jobs.is_empty(), "nothing is left at work")
	check(given[0].get_data() == Pictures.to_srgb(image).get_data(), "the same picture")
	check(held < 50_000, "the main thread was held for %d us" % held)
	check(await Pictures.to_srgb_apart(null, jobs) == null, "none is none")
