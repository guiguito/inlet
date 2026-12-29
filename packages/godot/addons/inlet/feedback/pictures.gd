extends RefCounted
## A picture made ready to send (GD-071), for feedback and support.

## The most the platform takes (section 9.3 of the feedback PRD).
const MOST_PIXELS := 25_000_000
## WebP holds no more on a side.
const WIDEST := 16383
## What the engine says it has decompressed, and has not: a resize of one ends the game, or never ends.
const NOT_DECOMPRESSED: Array[Image.Format] = [Image.FORMAT_ETC2_R11S, Image.FORMAT_ETC2_RG11S, Image.FORMAT_ETC2_RGB8A1]
## The quality is spent before the pixels, down to what the server itself goes down to.
const QUALITIES: Array[float] = [0.95, 0.9, 0.82, 0.72, 0.6]


## The type of the bytes of a picture, by their beginning, or nothing.
static func sniff(bytes: PackedByteArray) -> String:
	var head := bytes.slice(0, 12).hex_encode()
	if head.begins_with("89504e47"):
		return "image/png"
	if head.begins_with("ffd8ff"):
		return "image/jpeg"
	if head.begins_with("52494646") and head.substr(16) == "57454250":
		return "image/webp"
	return ""


## `{ok, bytes, media_type}`: the image in a type of `media_types`, no more than `most_bytes` and 25 million pixels, or `{ok:
## false}` when there is none. The image is left as it was. Takes a while: see `fit_apart`. It gives up between two encodings
## once `stop` holds anything.
static func fit(image: Image, media_types: PackedStringArray, most_bytes: int, stop: Array = []) -> Dictionary:
	var type := ""
	for one: String in ["image/webp", "image/jpeg", "image/png"]:
		if type == "" and media_types.has(one):
			type = one
	if type == "" or image == null or image.is_empty() or NOT_DECOMPRESSED.has(image.get_format()):
		return {"ok": false}
	var work: Image = image.duplicate()
	if work.is_compressed() and (work.decompress() != OK or work.is_compressed()):
		return {"ok": false}
	_shrink(work, minf(sqrt(float(MOST_PIXELS) / (work.get_width() * work.get_height())), float(WIDEST) / maxi(work.get_width(), work.get_height())))
	work = to_srgb(work)
	while true:
		var bytes := PackedByteArray()
		for quality: float in [1.0] if type == "image/png" else QUALITIES:
			if not stop.is_empty():
				return {"ok": false}
			bytes = _encode(work, type, quality)
			if bytes.is_empty():
				return {"ok": false}
			if bytes.size() <= most_bytes:
				return {"ok": true, "bytes": bytes, "media_type": type}
			# No quality makes it a third.
			if bytes.size() > most_bytes * 3 and quality > QUALITIES[-1]:
				break
		var was := work.get_size()
		_shrink(work, clampf(sqrt(float(most_bytes) / bytes.size()), 0.1, 0.9))
		# Of one pixel, or of what the engine will not resize.
		if work.get_size() == was:
			break
	return {"ok": false}


# What a half float of linear light is on a screen, and what it is as it is.
static var _screen := PackedByteArray()
static var _plain := PackedByteArray()


## A picture of a high dynamic range holds linear light, as that of a viewport with `hdr_2d`: this is it as the screen shows it,
## in eight bits, and another picture is given back as it is. Not `Image.linear_to_srgb`, which before 4.8 takes eight bits alone,
## where the dark tones are lost already.
static func to_srgb(image: Image) -> Image:
	if not is_linear(image):
		return image
	var linear: Image = image.duplicate()
	linear.clear_mipmaps()
	linear.convert(Image.FORMAT_RGBAH)
	if _screen.is_empty():
		var screen := PackedByteArray()
		var plain := PackedByteArray()
		screen.resize(65536)
		plain.resize(65536)
		# Those with the sign are below nothing, and stay 0.
		for half: int in 32768:
			var exponent := half >> 10
			var value := (half & 1023) * pow(2.0, -24) if exponent == 0 else (1024 + (half & 1023)) * pow(2.0, exponent - 25)
			value = minf(value, 1.0)
			plain[half] = roundi(value * 255.0)
			screen[half] = roundi((value * 12.92 if value <= 0.0031308 else 1.055 * pow(value, 1.0 / 2.4) - 0.055) * 255.0)
		_plain = plain
		_screen = screen
	var pixels := linear.get_data().to_int64_array()
	var made := PackedInt32Array()
	made.resize(pixels.size())
	for at: int in pixels.size():
		var one := pixels[at]
		# Masked before it is moved: the engine moves no number that is below zero.
		made[at] = _screen[one & 0xFFFF] | _screen[(one & 0xFFFF0000) >> 16] << 8 | _screen[(one & 0xFFFF00000000) >> 32] << 16 \
			| _plain[(one >> 48) & 0xFFFF if one >= 0 else 0] << 24
	return Image.create_from_data(linear.get_width(), linear.get_height(), false, Image.FORMAT_RGBA8, made.to_byte_array())


static func is_linear(image: Image) -> bool:
	return image != null and image.get_format() >= Image.FORMAT_RF and image.get_format() <= Image.FORMAT_RGBE9995


## Coroutine: `to_srgb` on a thread where there are threads, since it takes many frames' time.
static func to_srgb_apart(image: Image, jobs: Array[Apart]) -> Image:
	if not is_linear(image) or OS.has_feature("web") and not OS.has_feature("threads"):
		return to_srgb(image)
	var job := Apart.new()
	job.fitting = func(one: Image, _types: PackedStringArray, _most: int) -> Dictionary: return {"image": to_srgb(one)}
	job.thread = Thread.new()
	if job.thread.start(job.work.bind(image, PackedStringArray(), 0)) != OK:
		return to_srgb(image)
	jobs.append(job)
	await job.ended
	jobs.erase(job)
	return job.result.get("image")


static func _shrink(image: Image, by: float) -> void:
	if by < 1.0:
		image.resize(maxi(int(image.get_width() * by), 1), maxi(int(image.get_height() * by), 1), Image.INTERPOLATE_BILINEAR)


static func _encode(image: Image, type: String, quality: float) -> PackedByteArray:
	match type:
		"image/webp":
			return image.save_webp_to_buffer(true, quality)
		"image/jpeg":
			return image.save_jpg_to_buffer(quality)
	return image.save_png_to_buffer()


## Coroutine: `fit` on a thread where the platform has threads. `jobs` holds what is at work, for who leaves the game to
## `finish` it.
static func fit_apart(image: Image, media_types: PackedStringArray, most_bytes: int, jobs: Array[Apart]) -> Dictionary:
	if OS.has_feature("web") and not OS.has_feature("threads"):
		return fit(image, media_types, most_bytes)
	var job := Apart.new()
	# The flag and not the job, which would hold itself.
	job.fitting = fit.bind(job.stop)
	jobs.append(job)
	job.thread = Thread.new()
	# Its own copy: the project may change its own meanwhile.
	if job.thread.start(job.work.bind(image.duplicate(), media_types, most_bytes)) != OK:
		jobs.erase(job)
		return fit(image, media_types, most_bytes)
	await job.ended
	jobs.erase(job)
	return job.result


class Apart:
	extends RefCounted
	## `fit`, which an inner class does not see by its name.
	var fitting: Callable
	signal ended()
	var result := {"ok": false}
	var thread: Thread
	var stop: Array = []

	func work(image: Image, media_types: PackedStringArray, most_bytes: int) -> void:
		var made: Dictionary = fitting.call(image, media_types, most_bytes)
		_came_back.call_deferred(made)

	func _came_back(made: Dictionary) -> void:
		if thread != null:
			result = made
			finish()

	## Stops the work where it can, waits for the thread, and lets go of who awaits it.
	func finish() -> void:
		if thread != null:
			stop.append(true)
			thread.wait_to_finish()
			thread = null
			ended.emit()
