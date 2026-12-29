extends Node
## What tools/web-core.mjs exports and drives in a browser: the autoload with a module that does what the address says, since the
## store and the page of a web build can be tried nowhere else.

const Inlet := preload("res://addons/inlet/inlet.gd")
const Json := preload("res://addons/inlet/core/json.gd")
const Module := preload("res://addons/inlet/core/module.gd")

var inlet: Inlet


class Trial:
	extends Module
	var asked: Dictionary

	func _first_frame() -> void:
		var store := _core.store
		var mine := Store.key_of(Store.EVENTS, _core.runs.id(), "1", _core.ending("cdb_1"))
		match str(asked.get("do")):
			"write":
				store.write("a", {"text": "é😀\n\"", "tab": asked["tab"]})
				store.write("a", {"text": "é😀\n\"", "tab": asked["tab"], "again": true})
				store.write("gone", {"x": 1})
				for number: int in 3:
					store.append(mine, [{"tab": asked["tab"], "number": number}])
				store.append(mine, [{"tab": asked["tab"], "number": 3}, {"tab": asked["tab"], "number": 4}])
				store.remove("gone")
			"send":
				var turns: Array[int] = [0]
				_core.page.every(0.02, func() -> void: turns[0] += 1)
				var health: bool = await _core.health.lists("crash")
				var refused := await _core.requests.send(HTTPClient.METHOD_POST, "/v1/crash-databases/%s/reports" % asked["crash"], {}, "{}".to_utf8_buffer(), 10.0)
				var node: Node = asked["node"]
				var stranger := Core.Requests.new(node, "http://127.0.0.1:59999", "ipk_x")
				var nobody := await stranger.send(HTTPClient.METHOD_GET, "/v1/health", {}, PackedByteArray(), 10.0)
				var proofs := await _core.requests.send(HTTPClient.METHOD_GET, "/v1/support-databases/%s/client/conversations" % asked["support"], {"Inlet-Participant": "nobody"}, PackedByteArray(), 10.0)
				var refusal: Dictionary = refused["body"] if refused["body"] is Dictionary else {}
				say({"health": health, "refused": refused["status"], "code": Json.text_of(Json.dictionary_of(refusal, "error"), "code"), "nobody": nobody["reason"], "proofs": proofs["status"], "turns": turns[0]})
				return
		say({})

	func say(more: Dictionary) -> void:
		var rows := []
		for key: String in _core.store.keys(Store.EVENTS + "-"):
			rows.append_array(_core.store.rows(key))
		var told := {
			"a": _core.store.read("a"), "gone": _core.store.has("gone"), "rows": rows, "runs": _core.store.keys(Store.RUN + "-").size(), "run": _core.runs.id(),
			"installation": _core.identity.installation_id_for(&"config"), "ephemeral": _core.identity.is_ephemeral(), "lasting": _core.store.is_lasting(),
			"os": Core.Context.os(), "platform": Core.Context.platform(), "locale": Core.Context.locale(),
		}
		print("TRIAL ", Json.write(told.merged(more)))

	## GD-034: from within the page's own event.
	func _page_hidden() -> void:
		if asked.get("do") != "leave":
			return
		var begin := Time.get_ticks_usec()
		var sent := 0
		for number: int in 3:
			var report := {
				"eventId": Text.uuid_v7(_core.clock.now()), "timestamp": _core.clock.iso(), "sdk": Core.Context.sdk(), "platform": "other", "kind": "message", "release": {"version": "1"},
				"exception": {"type": "Leaving_%s" % asked["tab"], "message": "Report %d" % number, "handled": true, "frames": []}, "context": {"filling": "x".repeat(14_000)},
			}
			if _core.page.send_and_leave("/v1/crash-databases/%s/reports" % asked["crash"], {}, Json.write(report), _answered):
				sent += 1
		var is_too_much := _core.page.send_and_leave("/v1/crash-databases/%s/reports" % asked["crash"], {}, "x".repeat(30_000))
		print("TRIAL ", Json.write({"sent": sent, "is_too_much": not is_too_much, "ms": (Time.get_ticks_usec() - begin) / 1000.0}))

	func _answered(status: int) -> void:
		print("TRIAL ", Json.write({"answered": status}))


func _ready() -> void:
	var asked := {"node": self}
	@warning_ignore("unsafe_method_access")
	var search: String = JavaScriptBridge.get_interface("window")["location"]["search"]
	for pair: String in search.trim_prefix("?").split("&"):
		asked[pair.get_slice("=", 0)] = pair.get_slice("=", 1).uri_decode()
	inlet = Inlet.new()
	inlet.setup({"base_url": asked["url"], "publishable_key": asked["key"]})
	var trial := Trial.new(inlet._core, &"crash")
	trial.asked = asked
	inlet._modules.append(trial)
	trial.init({"database_id": asked["crash"]})
	get_tree().root.add_child.call_deferred(inlet)
