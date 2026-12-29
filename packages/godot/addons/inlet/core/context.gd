extends RefCounted
## What every module says of where it runs (9.3, GD-053), and nothing that tells one device from another (GD-023).

const Text := preload("text.gd")

const NAME := "inlet-godot"
## As in plugin.cfg (GD-103).
const VERSION := "0.1.0"

const PLATFORMS: Dictionary[String, String] = {
	"Windows": "windows", "macOS": "macos", "Linux": "linux", "Android": "android", "iOS": "ios", "Web": "web",
}
## The system under a browser, which Godot tells as a feature.
const HOSTS: Dictionary[String, String] = {
	"web_android": "Android", "web_ios": "iOS", "web_linuxbsd": "Linux", "web_macos": "macOS", "web_windows": "Windows",
}

static var _version := RegEx.create_from_string("\\A\\d+(?:\\.\\d+)*")


static func platform() -> String:
	return PLATFORMS.get(OS.get_name(), "other")


## `{name, version}`, without a version where it is not one that a person reads.
static func os() -> Dictionary:
	if OS.has_feature("web"):
		for feature: String in HOSTS:
			if OS.has_feature(feature):
				return {"name": HOSTS[feature]}
		return {"name": "other"}
	var name := OS.get_name()
	# Android's own version has its build number, which tells devices apart; the alias begins with what a person reads.
	var version := version_of(name, OS.get_version_alias() if name == "Android" else OS.get_version())
	return {"name": name} if version == "" else {"name": name, "version": version}


## The number a system's version begins with. A Linux without a version of its distribution gives the kernel's own text, which
## begins with none and tells machines apart.
static func version_of(name: String, full: String) -> String:
	var found := _version.search(full)
	if found == null:
		return ""
	var version := found.get_string()
	# Apple names 15.1 what the engine gives as 15.1.0.
	return version.trim_suffix(".0") if name in ["macOS", "iOS"] and version.count(".") > 1 else version


static func architecture() -> String:
	return Engine.get_architecture_name()


static func runtime() -> Dictionary:
	var version := Engine.get_version_info()
	return {"name": "godot", "version": "%d.%d.%d" % [version["major"], version["minor"], version["patch"]]}


## Empty when the system's is no language tag.
static func locale() -> String:
	return Text.bcp47(OS.get_locale())


static func sdk() -> Dictionary:
	return {"name": NAME, "version": VERSION}
