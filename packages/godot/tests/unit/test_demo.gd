extends "res://tests/test_case.gd"
## The demo's scenes (GD-090) load under the project's strict warnings, and each is shown, with no address typed.

const SCREENS: PackedStringArray = ["Connect", "Consent", "Form", "Support", "Config", "Errors", "Sent"]


func test_every_screen_of_the_demo_opens() -> void:
	var main: Node = (load("res://demo/main.tscn") as PackedScene).instantiate()
	tree.root.add_child(main)
	await frames(2)
	for screen: String in SCREENS:
		main.call("show_screen", screen)
		await frames(2)
		var shown: Control = main.get_node("%" + screen)
		check(shown.is_visible_in_tree() and shown.get_child_count() > 0, screen)
	main.queue_free()
	await frames(2)
	# A hook set by a screen would let nothing leave once that screen is freed: the demo's are an autoload's.
	for hook: Callable in [Inlet.crash.before_send, Inlet.analytics.before_send, Inlet.feedback.before_send, Inlet.support.before_send]:
		check(hook.is_valid(), "a hook of the demo outlives its screens")
