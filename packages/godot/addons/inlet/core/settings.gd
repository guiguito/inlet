extends RefCounted
## The settings of section 9.1, under `inlet/` in the Project Settings, and what they give with their feature tags (GD-003).

const ROOT := "inlet/"
## Whose settings are of the whole addon: `setup` takes the same names without their folder.
const COMMON := &"common"
const APP := "app"

const Json := preload("json.gd")

## `name: [default, description, hint, hint string]`, in the order the Project Settings show them.
const ALL: Dictionary[String, Array] = {
	"base_url": ["", "The address of your Inlet, like https://inlet.example.com. The final one: a redirect is not followed."],
	"publishable_key": ["", "A publishable client key, which begins with ipk_. Never a secret key: whatever is here is in every build."],
	"auto_start": [true, "Start every module that has a database ID before the first scene. Off: each waits for its init()."],
	"send_from_editor": [false, "Send crash reports and events of a game run from the editor, too."],
	"debug": [false, "Print what the SDK does, as the signal debug_message says it."],
	"app/version": ["", "The version of the application. Empty: that of the project, application/config/version."],
	"app/build": ["", "The build, when one version has several."],
	"app/id": ["", "The identifier of the application, like com.example.game."],
	"crash/database_id": ["", "The crash database, which begins with cdb_. Empty: the module does not start."],
	"crash/enabled": [true, "Whether errors are captured from the start."],
	"crash/channel": ["", "The channel of the release, like beta or steam."],
	"crash/engine_errors": [false, "Capture the errors of the engine that no script of the game caused, too."],
	"crash/unclean_exit": [true, "Report a run that ended without leaving: an engine that died, a game that was killed."],
	"crash/identity": [true, "Attach the session, and the installation while analytics is on. The user ID you set is sent either way."],
	"analytics/database_id": ["", "The analytics database, which begins with adb_. Empty: the module does not start."],
	"analytics/enabled": [true, "How analytics starts when the player has chosen nothing. Off, where a player must agree first."],
	"analytics/session_timeout_minutes": [30, "Minutes without playing after which a session is over.", PROPERTY_HINT_RANGE, "1,240"],
	"config/database_id": ["", "The config database, which begins with cfg_. Empty: the module does not start."],
	"config/defaults_file": ["", "The values used until Inlet has answered: a JSON file exported from History.", PROPERTY_HINT_FILE, "*.json"],
	"config/installation_id": [true, "Keep a random ID on the device, so that a share of the players stays the same. Off, where a player must agree first."],
	"config/activation": ["launch", "Whether a new answer waits for the next launch, or is used at once.", PROPERTY_HINT_ENUM, "launch,immediate"],
	"feedback/database_id": ["", "The feedback database, which begins with fdb_. Empty: the module does not start."],
	"feedback/identity": [true, "Attach the session, the user ID, and the installation while analytics is on. Off: none of them."],
	"support/database_id": ["", "The support database, which begins with sup_. Empty: the module does not start."],
	"support/identity": [true, "Attach the session, the user ID, and the installation while analytics is on. Off: none, but a user token still says who."],
	"support/keep_secret": [true, "On the web, keep the proof of who wrote in the page's storage, which every game of the same address can read."],
}

## What the ID of each module's database begins with.
const PREFIXES: Dictionary[StringName, String] = {&"crash": "cdb_", &"analytics": "adb_", &"config": "cfg_", &"feedback": "fdb_", &"support": "sup_"}

static var _address := RegEx.create_from_string("\\Ahttps?://(?:[A-Za-z0-9._-]+|\\[[0-9A-Fa-f:.]+\\])(?::([0-9]{1,5}))?(?:/[^\\s?#]*)?\\z")


## The value of a setting, the one for a feature tag of this build before the plain one.
static func value(name: String) -> Variant:
	var path := ROOT + name
	var default: Variant = ALL[name][0]
	# A setting that has its default is not in an exported project, and its override would then be looked for in vain.
	if not ProjectSettings.has_setting(path):
		ProjectSettings.set_setting(path, default)
	var given: Variant = fitted(ProjectSettings.get_setting_with_override(path), default)
	return given if given != null else default


## A value of the kind of its default, or null when it is of another. One whose default is null may be of any kind.
static func fitted(given: Variant, default: Variant) -> Variant:
	match typeof(default):
		TYPE_NIL:
			return given
		TYPE_FLOAT when given is int:
			var whole: int = given
			return float(whole)
		TYPE_INT when given is float:
			var number: float = given
			return roundi(number)
		TYPE_STRING when given is StringName:
			return str(given)
	return given if typeof(given) == typeof(default) else null


## The settings of a module, or those of the whole addon, without their folder.
static func of(module: StringName) -> Dictionary:
	var found := {}
	for name: String in ALL:
		var folder := name.get_slice("/", 0) if name.contains("/") else ""
		if folder == module or (module == COMMON and folder in ["", APP]):
			found[name.get_slice("/", 1) if folder != "" else name] = value(name)
	if module == COMMON and found["version"] == "":
		found["version"] = str(ProjectSettings.get_setting("application/config/version", ""))
	return found


## What is wrong with those of the whole addon, in a sentence that says what to do, or nothing (GD-005).
static func wrong(common: Dictionary) -> String:
	var base_url := Json.text_of(common, "base_url")
	var key := Json.text_of(common, "publishable_key")
	if key.begins_with("isk_"):
		return "a secret key (isk_…) must never be in a game. Give a publishable client key (ipk_…), and revoke this one if a build left with it."
	if not key.begins_with("ipk_"):
		return "it needs a publishable client key (ipk_…), in Project Settings under Inlet or in setup()."
	if base_url == "":
		return "it needs the address of your Inlet, in Project Settings under Inlet or in setup()."
	var address := _address.search(base_url)
	if address == null or address.get_string(1).to_int() > 65535 or address.get_string(1).trim_prefix("0") == "" and address.get_string(1) != "":
		return "the base URL is not an address like https://inlet.example.com."
	if base_url.rstrip("/").ends_with("/v1"):
		return "the base URL is the address of your Inlet without /v1, like https://inlet.example.com."
	if Json.text_of(common, "version").strip_edges() == "":
		return "it needs a version: application/config/version in the Project Settings, or version in setup()."
	return ""


static func wrong_database(module: StringName, database_id: Variant) -> String:
	if database_id is String:
		var id: String = database_id
		if id.begins_with(PREFIXES[module]) and id.length() > 4 and id.is_valid_ascii_identifier():
			return ""
	return "it needs the ID of its database, which begins with %s, as database_id." % PREFIXES[module]
