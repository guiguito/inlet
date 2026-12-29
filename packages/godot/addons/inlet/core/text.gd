extends RefCounted
## Text and identifiers, by the rules of `@inlet/shared` (GD-100). tests/examples/text.json holds both to them.
## `sanitizeText` is not here: a string of Godot can hold neither U+0000 nor half of a surrogate pair (CR-011).

## What JavaScript trims, some of which `strip_edges` leaves.
const SPACES := " \t\n\r\f\u000b\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

static var _uuid := RegEx.create_from_string("\\A[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\\z")
static var _tag := RegEx.create_from_string("\\A[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\\z")
static var _crypto := Crypto.new()

# The bytes that are not UTF-8, in a text of one character for each byte: a lead without what must follow it, or what
# follows without its lead.
static var _not_utf8 := RegEx.create_from_string(
	"[\\xC0\\xC1\\xF5-\\xFF]|[\\xC2-\\xDF](?![\\x80-\\xBF])|\\xE0(?![\\xA0-\\xBF][\\x80-\\xBF])|[\\xE1-\\xEC\\xEE\\xEF](?![\\x80-\\xBF]{2})"
	+ "|\\xED(?![\\x80-\\x9F][\\x80-\\xBF])|\\xF0(?![\\x90-\\xBF][\\x80-\\xBF]{2})|[\\xF1-\\xF3](?![\\x80-\\xBF]{3})|\\xF4(?![\\x80-\\x8F][\\x80-\\xBF]{2})"
	+ "|(?<![\\xC2-\\xF4])(?<![\\xE0-\\xF4][\\x80-\\xBF])(?<![\\xF0-\\xF4][\\x80-\\xBF]{2})[\\x80-\\xBF]"
)


## GD-101: as the server counts, in UTF-16 units.
static func utf16_length(text: String) -> int:
	return text.to_utf16_buffer().size() / 2


## At most `most` UTF-16 units, and no character cut in two (CR-011).
static func truncate(text: String, most: int) -> String:
	var cut := text.left(maxi(most, 0))
	var over := utf16_length(cut) - most
	var end := cut.length()
	while over > 0 and end > 0:
		end -= 1
		over -= 2 if cut.unicode_at(end) > 0xFFFF else 1
	return cut.left(end)


## What the bytes say, or nothing when they are not UTF-8. The engine would replace what is wrong, and print a line for each.
static func utf8(bytes: PackedByteArray) -> String:
	if bytes.has(0) or _not_utf8.search(bytes.get_string_from_ascii()) != null:
		return ""
	return bytes.get_string_from_utf8()


static func normalize_uuid(value: String) -> String:
	# Without this, a text of any length would be made lower case first.
	if value.length() > 36:
		return ""
	var lower := value.to_lower()
	return _dashed(lower.replace("-", "")) if _uuid.search(lower) != null else ""


## Time-ordered (RFC 9562): the session, the run, an event.
static func uuid_v7(now_ms: int) -> String:
	return _dashed("%012x" % (maxi(now_ms, 0) & 0xFFFFFFFFFFFF) + _random_after_time(0x70))


## Random alone: the installation, which says nothing of when it was made.
static func uuid_v4() -> String:
	return _dashed(_crypto.generate_random_bytes(6).hex_encode() + _random_after_time(0x40))


static func _random_after_time(version: int) -> String:
	var bytes := _crypto.generate_random_bytes(10)
	bytes[0] = (bytes[0] & 0x0F) | version
	bytes[2] = (bytes[2] & 0x3F) | 0x80
	return bytes.hex_encode()


static func _dashed(hex: String) -> String:
	return "-".join([hex.substr(0, 8), hex.substr(8, 4), hex.substr(12, 4), hex.substr(16, 4), hex.substr(20)])


## AN-016: what a project passes where nobody is signed in.
static func is_placeholder_user_id(value: String) -> bool:
	var text := value.lstrip(SPACES).rstrip(SPACES).to_lower()
	# JavaScript lowers U+0130 to an "i" and a dot above it, Godot to an "i" alone: such a text is none of these.
	return not value.contains("\u0130") and text in ["", "null", "undefined", "none", "nil", "anonymous", "guest", "unknown", "0", "-1"] or normalize_uuid(text) == "00000000-0000-0000-0000-000000000000"


static func sha256_hex(text: String) -> String:
	return text.sha256_text()


## `fr_CA` as `fr-CA`, without an encoding or what follows `@`; nothing when it is no language tag, which the server would refuse.
static func bcp47(locale: String) -> String:
	var parts := locale.strip_edges().get_slice("@", 0).get_slice(".", 0).replace("_", "-").split("-", false)
	if parts.is_empty():
		return ""
	parts[0] = parts[0].to_lower()
	for at: int in range(1, parts.size()):
		if parts[at].length() == 4:
			parts[at] = parts[at].left(1).to_upper() + parts[at].substr(1).to_lower()
		elif parts[at].length() == 2:
			parts[at] = parts[at].to_upper()
	var tag := "-".join(parts)
	return tag if tag.length() <= 35 and _tag.search(tag) != null else ""
